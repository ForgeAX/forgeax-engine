import { clampScalar } from './internal-math.js';
// SI-metric (m, m/s, m/s^2) ForgeaX Y-up implementation of Water Waves:
// - Engine/Plugins/Experimental/Water/Source/Runtime/Public/WaterWaves.h (lines 12-132)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterWaves.cpp (lines 20-197)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Public/GerstnerWaterWaves.h (lines 10-214)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/GerstnerWaterWaves.cpp (lines 14-146)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Public/GerstnerWaveEvaluation.h (lines 18-39)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/GerstnerWaveEvaluation.cpp (lines 7-154)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyComponent.cpp (lines 156-168, 2012-2095)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyTypes.cpp (lines 395-450)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterViewExtension.cpp (lines 122-161, 225-335)
// - Engine/Source/Runtime/Core/Public/Misc/LargeWorldRenderPosition.h (lines 14, 30-33, 73-79)
// - Engine/Source/Runtime/Core/Public/Math/RandomStream.h (lines 63-67, 115-124, 221-224, 362-365)

import {
  err,
  ok,
  type Result,
  type WaterWaveSetAsset,
  type WaterWaveSetSource,
  type WaterWaveSource,
} from '@forgeax/engine-types';
import type { Vec2, Vec3, WaterBodyType, WaterError } from './contracts.js';

/**  GerstnerWaterWaves.cpp:16 & GerstnerWaveFunctions:11 — 980.0 cm/s^2 * 0.01 = 9.8 m/s^2. */
export const WATER_WAVE_GRAVITY_M_PER_SEC2 = 9.8;

/**  LargeWorldRenderPosition.h:14 — LWC_RENDER_TILE_SIZE = 2097152.0 cm * 0.01 = 20971.52 m. */
export const WATER_WAVE_LWC_TILE_LENGTH_M = 20971.52;

/**  GerstnerWaveEvaluation.cpp:13 & GerstnerWaveFunctions:325 — BlendZoneWidth = 400.0 cm * 0.01 = 4.0 m. */
export const WATER_WAVE_EDGE_BLEND_WIDTH_M = 4.0;

/**  GerstnerWaveFunctions:13 — SteepnessThreshold = 50 (dimensionless ratio). */
export const WATER_WAVE_STEEPNESS_THRESHOLD = 50.0;

/**  WaterBodyComponent.cpp:113 — TargetWaveMaskDepth = 2048.0f cm * 0.01 = 20.48 m. */
export const WATER_WAVE_DEFAULT_TARGET_MASK_DEPTH_M = 20.48;

/**  WaterBodyComponent.h:695 — FixedWaterDepth = 512.0 cm * 0.01 = 5.12 m. */
export const WATER_WAVE_DEFAULT_FIXED_DEPTH_M = 5.12;

/**  WaterDataFunctions:203 — GroundHeight - 256.0 cm * 0.01 = 2.56 m. */
export const WATER_INFO_EMPTY_UNDERGROUND_OFFSET_M = 2.56;

/**  WaterUtils.cpp:GetWaterMaxFlowVelocity(false) — 1024.0 cm/s * 0.01 = 10.24 m/s. */
export const WATER_INFO_MAX_FLOW_VELOCITY_M_PER_SEC = 10.24;

/**  GerstnerWaterWaves.cpp:136 — minimum generated wave amplitude 0.0001 cm * 0.01 = 1e-6 m. */
const MIN_GENERATED_WAVE_AMPLITUDE_M = 0.000001;

/**  GerstnerWaterWaves.h:103 & WaterViewExtension.cpp:265 — MaxWavesPerGerstnerWaves = 4096. */
export const WATER_WAVE_UPLOAD_CAPACITY = 4096;

/** 64 bytes (4 x vec4) per GPU WaterBodyData row (WaterViewExtension.cpp:122-133 + ABI-1 timeAndMask). */
export const WATER_BODY_DATA_STRIDE_BYTES = 64;

/** 32 bytes (2 x vec4) per GPU FGerstnerWaveData row (WaterViewExtension.cpp:149-161). */
export const WATER_GERSTNER_WAVE_STRIDE_BYTES = 32;

const TWO_PI = Math.PI * 2;
const DEG_TO_RAD = Math.PI / 180;
const UP_VECTOR_Y: Vec3 = Object.freeze([0, 1, 0]);

export const WATER_BODY_GPU_FLAGS = Object.freeze({
  USE_WATER_INFO: 1 << 0,
  USE_FIXED_DEPTH: 1 << 1,
  USE_FIXED_Z: 1 << 2,
  USE_FIXED_VELOCITY: 1 << 3,
  DISABLE_DYNAMIC_BOUNDS_CLIP: 1 << 4,
} as const);

export const SIMPLE_GERSTNER_WAVE_GENERATOR_ID = 'gerstner-simple' as const;
export const SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION = '1' as const;

/**  UGerstnerWaterWaveGeneratorSimple defaults in SI meters (GerstnerWaterWaves.h:103-144, cm * 0.01). */
export interface SimpleGerstnerWaveGeneratorConfig {
  readonly count: number;
  readonly randomness: number;
  readonly wavelengthMinM: number;
  readonly wavelengthMaxM: number;
  readonly wavelengthFalloff: number;
  readonly amplitudeMinM: number;
  readonly amplitudeMaxM: number;
  readonly amplitudeFalloff: number;
  readonly windAngleDegrees: number;
  readonly directionAngularSpreadDegrees: number;
  readonly smallWaveSteepness: number;
  readonly largeWaveSteepness: number;
  readonly steepnessFalloff: number;
}

export const SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS: SimpleGerstnerWaveGeneratorConfig =
  Object.freeze({
    count: 16,
    randomness: 0.0,
    wavelengthMinM: 5.21,
    wavelengthMaxM: 60.0,
    wavelengthFalloff: 2.0,
    amplitudeMinM: 0.04,
    amplitudeMaxM: 0.8,
    amplitudeFalloff: 2.0,
    windAngleDegrees: 0.0,
    directionAngularSpreadDegrees: 1325.0,
    smallWaveSteepness: 0.4,
    largeWaveSteepness: 0.2,
    steepnessFalloff: 1.0,
  });

/**
 *  `/Water/Waves/GerstnerWaves_Ocean` (`WaterEditorSettings.cpp:170-175`):
 * overrides `SmallWaveSteepness = 0.1f` while keeping `LargeWaveSteepness = 0.2f`.
 */
export const GERSTNER_WAVES_OCEAN_GENERATOR_DEFAULTS: SimpleGerstnerWaveGeneratorConfig =
  Object.freeze({
    ...SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS,
    smallWaveSteepness: 0.1,
    largeWaveSteepness: 0.2,
  });

/**  FGerstnerWave (GerstnerWaterWaves.h:10-45, GerstnerWaterWaves.cpp:14-22) in SI meters. */
export interface CookedGerstnerWave {
  readonly directionXZ: Vec2;
  readonly wavelengthM: number;
  readonly amplitudeM: number;
  readonly steepness: number;
  readonly dispersionRadPerM: number;
  readonly waveVectorXZ: Vec2;
  /** Angular frequency omega = sqrt(dispersion * gravity) in rad/s (Gerstner wave angular frequency). */
  readonly waveSpeedRadPerSec: number;
  readonly wka: number;
  /** Horizontal displacement amplitude Q = Amplitude * (Steepness / WKA) in meters. */
  readonly qM: number;
  readonly phaseOffsetRad: number;
}

/**  UGerstnerWaterWaves cooked representation (GerstnerWaterWaves.h:170-214, GerstnerWaterWaves.cpp:82-105). */
export interface CookedGerstnerWaveSet {
  readonly inputDigest: string;
  readonly waves: readonly CookedGerstnerWave[];
  readonly maxWaveHeightM: number;
  readonly timeSource: 'fixed-step' | 'scene-clock';
  readonly revision?: number;
}

/**  FWaveInfo (WaterBodyTypes.h:55-67) in SI meters and ForgeaX Y-up normal. */
export interface WaterWaveInfo {
  referenceTimeSeconds: number;
  attenuationFactor: number;
  heightM: number;
  maxHeightM: number;
  normalYUp: Vec3;
}

export interface GerstnerWaveOffsetSample {
  readonly offsetM: Vec3;
  readonly normalContributionYUp: Vec3;
  readonly offset1DM: number;
}

export interface GerstnerEvaluation {
  readonly heightM: number;
  readonly normalYUp: Vec3;
}

const randomFloatScratchBuffer = new ArrayBuffer(4);
const randomUint32View = new Uint32Array(randomFloatScratchBuffer);
const randomFloat32View = new Float32Array(randomFloatScratchBuffer);

/**
 * Bit-exact IEEE-754 translation of FRandomStream (Engine/Source/Runtime/Core/Public/Math/RandomStream.h:19-375).
 */
export class UeRandomStream {
  private readonly initialSeed: number;
  private currentSeed: number;

  constructor(seed = 0) {
    this.initialSeed = Math.trunc(seed) | 0;
    this.currentSeed = this.initialSeed >>> 0;
  }

  reset(): void {
    this.currentSeed = this.initialSeed >>> 0;
  }

  getFraction(): number {
    // RandomStream.h:362-365 — Seed = (Seed * 196314165U) + 907633515U
    this.currentSeed = (Math.imul(this.currentSeed, 196314165) + 907633515) >>> 0;
    // RandomStream.h:121-123 — *(uint32*)&Result = 0x3F800000U | (Seed >> 9); return Result - 1.0f;
    randomUint32View[0] = (0x3f800000 | (this.currentSeed >>> 9)) >>> 0;
    return (randomFloat32View[0] ?? 1.0) - 1.0;
  }

  fRandRange(minValue: number, maxValue: number): number {
    // RandomStream.h:221-224
    return minValue + (maxValue - minValue) * this.getFraction();
  }
}

function lerpScalar(startValue: number, endValue: number, alpha: number): number {
  return startValue + (endValue - startValue) * alpha;
}

function lerpVec3(startVec: Vec3, endVec: Vec3, alpha: number): Vec3 {
  return [
    lerpScalar(startVec[0], endVec[0], alpha),
    lerpScalar(startVec[1], endVec[1], alpha),
    lerpScalar(startVec[2], endVec[2], alpha),
  ];
}

function getSafeNormalVec3(vec: Vec3): Vec3 {
  const lengthSq = vec[0] * vec[0] + vec[1] * vec[1] + vec[2] * vec[2];
  if (lengthSq <= 1e-16) {
    return UP_VECTOR_Y;
  }
  const invLength = 1 / Math.sqrt(lengthSq);
  return [vec[0] * invLength, vec[1] * invLength, vec[2] * invLength];
}

function normalizeDirectionXZ(directionXZ: Vec2): Vec2 {
  const length = Math.hypot(directionXZ[0], directionXZ[1]);
  if (!Number.isFinite(length) || length <= 1e-12) {
    return Object.freeze([1, 0]);
  }
  return Object.freeze([directionXZ[0] / length, directionXZ[1] / length]);
}

export function validWaterWaveSource(value: unknown): value is WaterWaveSource {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  const dir = candidate.directionXZ;
  if (
    !Array.isArray(dir) ||
    dir.length !== 2 ||
    typeof dir[0] !== 'number' ||
    typeof dir[1] !== 'number' ||
    !Number.isFinite(dir[0]) ||
    !Number.isFinite(dir[1]) ||
    Math.hypot(dir[0], dir[1]) <= 0
  ) {
    return false;
  }
  return (
    typeof candidate.wavelengthM === 'number' &&
    Number.isFinite(candidate.wavelengthM) &&
    candidate.wavelengthM > 0 &&
    typeof candidate.amplitudeM === 'number' &&
    Number.isFinite(candidate.amplitudeM) &&
    candidate.amplitudeM >= 0 &&
    typeof candidate.steepness === 'number' &&
    Number.isFinite(candidate.steepness)
  );
}

const SIMPLE_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'count',
  'randomness',
  'wavelengthMinM',
  'wavelengthMaxM',
  'wavelengthFalloff',
  'amplitudeMinM',
  'amplitudeMaxM',
  'amplitudeFalloff',
  'windAngleDegrees',
  'directionAngularSpreadDegrees',
  'smallWaveSteepness',
  'largeWaveSteepness',
  'steepnessFalloff',
]);

const SIMPLE_NONNEGATIVE_KEYS = [
  'randomness',
  'wavelengthFalloff',
  'amplitudeFalloff',
  'directionAngularSpreadDegrees',
  'smallWaveSteepness',
  'largeWaveSteepness',
  'steepnessFalloff',
] as const;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function formatConfigBound(
  record: Readonly<Record<string, unknown>>,
  key: keyof SimpleGerstnerWaveGeneratorConfig,
  resolved: number,
  fallback: number,
): string {
  return record[key] === undefined || record[key] === fallback
    ? `default ${fallback}`
    : String(resolved);
}

function diagnoseSimpleConfigBounds(
  record: Readonly<Record<string, unknown>>,
  resolved: SimpleGerstnerWaveGeneratorConfig,
): string | undefined {
  const d = SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS;
  if (
    !Number.isInteger(resolved.count) ||
    resolved.count < 1 ||
    resolved.count > WATER_WAVE_UPLOAD_CAPACITY
  ) {
    return `waveSource.generatorConfig.count (${resolved.count}) must be an integer in [1, ${WATER_WAVE_UPLOAD_CAPACITY}]`;
  }
  if (resolved.wavelengthMinM <= 0) {
    return `waveSource.generatorConfig.wavelengthMinM (${resolved.wavelengthMinM}) must be > 0`;
  }
  if (resolved.wavelengthMaxM < resolved.wavelengthMinM) {
    const minDesc = formatConfigBound(
      record,
      'wavelengthMinM',
      resolved.wavelengthMinM,
      d.wavelengthMinM,
    );
    return `waveSource.generatorConfig.wavelengthMinM (${minDesc}) must be <= wavelengthMaxM (${resolved.wavelengthMaxM})`;
  }
  if (resolved.amplitudeMinM < 0) {
    return `waveSource.generatorConfig.amplitudeMinM (${resolved.amplitudeMinM}) must be >= 0`;
  }
  if (resolved.amplitudeMaxM < resolved.amplitudeMinM) {
    const minDesc = formatConfigBound(
      record,
      'amplitudeMinM',
      resolved.amplitudeMinM,
      d.amplitudeMinM,
    );
    return `waveSource.generatorConfig.amplitudeMinM (${minDesc}) must be <= amplitudeMaxM (${resolved.amplitudeMaxM})`;
  }
  for (const key of SIMPLE_NONNEGATIVE_KEYS) {
    if (resolved[key] < 0) {
      return `waveSource.generatorConfig.${key} (${resolved[key]}) must be >= 0`;
    }
  }
  return undefined;
}

/** Return the first failing SimpleGerstnerWaveGeneratorConfig constraint, or `undefined` when valid. */
export function diagnoseSimpleGerstnerConfig(rawConfig: unknown): string | undefined {
  if (typeof rawConfig !== 'object' || rawConfig === null || Array.isArray(rawConfig)) {
    return 'waveSource.generatorConfig must be an object';
  }
  const record = rawConfig as Record<string, unknown>;
  for (const [key, val] of Object.entries(record)) {
    if (!SIMPLE_CONFIG_KEYS.has(key)) {
      return `waveSource.generatorConfig.${key} is not a supported SimpleGerstnerWaveGeneratorConfig key`;
    }
    if (!isFiniteNumber(val)) {
      return `waveSource.generatorConfig.${key} must be a finite number (got ${String(val)})`;
    }
  }
  return diagnoseSimpleConfigBounds(record, resolveSimpleGerstnerConfig(record));
}

export function validSimpleGerstnerConfig(
  rawConfig: unknown,
): rawConfig is Partial<SimpleGerstnerWaveGeneratorConfig> {
  return diagnoseSimpleGerstnerConfig(rawConfig) === undefined;
}

function resolveSimpleGerstnerConfig(
  rawConfig: Readonly<Record<string, unknown>> | undefined,
): SimpleGerstnerWaveGeneratorConfig {
  const d = SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS;
  if (!rawConfig) return d;
  const pick = (key: keyof SimpleGerstnerWaveGeneratorConfig): number => {
    const val = rawConfig[key];
    return isFiniteNumber(val) ? val : d[key];
  };
  return {
    count: pick('count'),
    randomness: pick('randomness'),
    wavelengthMinM: pick('wavelengthMinM'),
    wavelengthMaxM: pick('wavelengthMaxM'),
    wavelengthFalloff: pick('wavelengthFalloff'),
    amplitudeMinM: pick('amplitudeMinM'),
    amplitudeMaxM: pick('amplitudeMaxM'),
    amplitudeFalloff: pick('amplitudeFalloff'),
    windAngleDegrees: pick('windAngleDegrees'),
    directionAngularSpreadDegrees: pick('directionAngularSpreadDegrees'),
    smallWaveSteepness: pick('smallWaveSteepness'),
    largeWaveSteepness: pick('largeWaveSteepness'),
    steepnessFalloff: pick('steepnessFalloff'),
  };
}

/**
 * 1:1 translation of UGerstnerWaterWaveGeneratorSimple::GenerateGerstnerWaves_Implementation
 * (GerstnerWaterWaves.cpp:115-139) with bit-exact FRandomStream seeding and PRNG call order.
 */
export function generateSimpleGerstnerWaves(
  waveSource: Exclude<
    NonNullable<WaterWaveSetSource['waveSource']>,
    { readonly kind: 'predefined' }
  >,
): Result<readonly WaterWaveSource[], WaterError> {
  const configIssue =
    waveSource.generatorConfig === undefined
      ? undefined
      : diagnoseSimpleGerstnerConfig(waveSource.generatorConfig);
  if (configIssue !== undefined) {
    return err({
      code: 'invalid-source',
      expected: configIssue,
      hint: 'ensure count in [1..4096], wavelengthMinM <= wavelengthMaxM, amplitudeMinM <= amplitudeMaxM, and non-negative falloffs/steepness',
    });
  }
  const config = resolveSimpleGerstnerConfig(waveSource.generatorConfig);
  const localSeed = new UeRandomStream(waveSource.seed ?? 0);
  const numWaves = config.count;
  const outWaves: WaterWaveSource[] = [];

  for (let i = 0; i < numWaves; i++) {
    // GerstnerWaterWaves.cpp:124 — always consumes 1 FRandRange step per wave even when Randomness == 0
    const jitter = localSeed.fRandRange(
      config.randomness * (-1.0 / numWaves),
      config.randomness * (1.0 / numWaves),
    );
    const alpha = clampScalar(1.0 - i / numWaves + jitter, 0.0, 1.0);

    // GerstnerWaterWaves.cpp:129-133 — base wind direction + RotateAngleAxis around UpVector for i > 0
    let angleDeg = config.windAngleDegrees;
    if (i > 0) {
      angleDeg += localSeed.fRandRange(
        -config.directionAngularSpreadDegrees,
        config.directionAngularSpreadDegrees,
      );
    }
    const angleRad = angleDeg * DEG_TO_RAD;
    const directionXZ: Vec2 = Object.freeze([Math.cos(angleRad), Math.sin(angleRad)]);

    // GerstnerWaterWaves.cpp:135-137
    const wavelengthM = lerpScalar(
      config.wavelengthMinM,
      config.wavelengthMaxM,
      alpha ** config.wavelengthFalloff,
    );
    const amplitudeM = Math.max(
      lerpScalar(config.amplitudeMinM, config.amplitudeMaxM, alpha ** config.amplitudeFalloff),
      MIN_GENERATED_WAVE_AMPLITUDE_M,
    );
    const steepness = lerpScalar(
      config.largeWaveSteepness,
      config.smallWaveSteepness,
      (i / numWaves) ** config.steepnessFalloff,
    );

    outWaves.push(
      Object.freeze({
        directionXZ,
        wavelengthM,
        amplitudeM,
        steepness,
      }),
    );
  }

  return ok(Object.freeze(outWaves));
}

/**  UGerstnerWaterWaves::RecomputeWaves (GerstnerWaterWaves.cpp:100-104) — MaxWaveHeight += Params.Amplitude. */
export function waterWaveAmplitudeBound(
  waves: readonly Pick<WaterWaveSource, 'amplitudeM'>[],
): number {
  let maxWaveHeightM = 0;
  for (const wave of waves) {
    if (Number.isFinite(wave.amplitudeM) && wave.amplitudeM > 0) {
      maxWaveHeightM += wave.amplitudeM;
    }
  }
  return maxWaveHeightM;
}

/**  FGerstnerWave::Recompute() (GerstnerWaterWaves.cpp:14-22) in SI meters. */
export function recomputeGerstnerWave(source: WaterWaveSource): CookedGerstnerWave {
  const directionXZ = normalizeDirectionXZ(source.directionXZ);
  const wavelengthM = Math.max(source.wavelengthM, 1e-6);
  const amplitudeM = Math.max(source.amplitudeM, 0);
  const steepness = source.steepness;
  const dispersionRadPerM = TWO_PI / wavelengthM;
  const waveVectorXZ: Vec2 = Object.freeze([
    directionXZ[0] * dispersionRadPerM,
    directionXZ[1] * dispersionRadPerM,
  ]);
  const waveSpeedRadPerSec = Math.sqrt(dispersionRadPerM * WATER_WAVE_GRAVITY_M_PER_SEC2);
  const wka = amplitudeM * dispersionRadPerM;
  // GerstnerWaterWaves.cpp:21 — Q = Amplitude * (Steepness / WKA); guarded against 0/0 when Amplitude == 0
  const qM = amplitudeM > 0 && wka > 0 ? amplitudeM * (steepness / wka) : 0;

  return Object.freeze({
    directionXZ,
    wavelengthM,
    amplitudeM,
    steepness,
    dispersionRadPerM,
    waveVectorXZ,
    waveSpeedRadPerSec,
    wka,
    qM,
    phaseOffsetRad: 0,
  });
}

/**  UGerstnerWaterWaves::RecomputeWaves (GerstnerWaterWaves.cpp:82-105). */
export function cookGerstnerWaveSet(
  asset: Pick<WaterWaveSetAsset, 'inputDigest' | 'waves' | 'maxWaveHeightM' | 'timeSource'>,
  revision?: number,
): CookedGerstnerWaveSet {
  const waves = Object.freeze(asset.waves.map(recomputeGerstnerWave));
  const computedMaxM = waterWaveAmplitudeBound(waves);
  const maxWaveHeightM = Number.isFinite(asset.maxWaveHeightM)
    ? Math.max(asset.maxWaveHeightM, computedMaxM)
    : computedMaxM;
  return Object.freeze({
    inputDigest: asset.inputDigest,
    waves,
    maxWaveHeightM,
    timeSource: asset.timeSource,
    ...(revision === undefined ? {} : { revision }),
  });
}

/**  TLargeWorldRenderScalar::MakeTile (LargeWorldRenderPosition.h:30-33) — floor(Value / TileSize + 0.5). */
export function waterLwcMakeTileScalarM(valueM: number): number {
  return Math.floor(valueM / WATER_WAVE_LWC_TILE_LENGTH_M + 0.5);
}

/**  TLargeWorldRenderScalar::GetOffset (LargeWorldRenderPosition.h:73-79) — centered on [-10485.76, +10485.76) m. */
export function waterLwcTileOffsetScalarM(valueM: number): number {
  const tile = waterLwcMakeTileScalarM(valueM);
  return valueM - tile * WATER_WAVE_LWC_TILE_LENGTH_M;
}

/**  FLargeWorldRenderPosition(InPosition).GetOffset() on horizontal world XZ (GerstnerWaterWaves.cpp:66,73). */
export function waterLwcTileOffsetXZ(worldXZ: Vec2): Vec2 {
  return [waterLwcTileOffsetScalarM(worldXZ[0]), waterLwcTileOffsetScalarM(worldXZ[1])];
}

/**
 *  BlendWaveBetweenLWCTiles (GerstnerWaveEvaluation.cpp:10-27).
 * Blends wave sin/cos over 4.0 m on each side of the 20971.52 m LWC tile boundary.
 */
function blendWaveBetweenLwcTiles(
  wave: CookedGerstnerWave,
  lwcPositionXZ: Vec2,
  timeSeconds: number,
  waveSin: number,
  waveCos: number,
): readonly [number, number] {
  const halfTileM = WATER_WAVE_LWC_TILE_LENGTH_M * 0.5;
  const borderDistX = halfTileM - Math.abs(lwcPositionXZ[0]);
  const borderDistZ = halfTileM - Math.abs(lwcPositionXZ[1]);
  if (
    borderDistX >= WATER_WAVE_EDGE_BLEND_WIDTH_M &&
    borderDistZ >= WATER_WAVE_EDGE_BLEND_WIDTH_M
  ) {
    return [waveSin, waveCos];
  }
  const blendAlpha =
    clampScalar(borderDistX / WATER_WAVE_EDGE_BLEND_WIDTH_M, 0.0, 1.0) *
    clampScalar(borderDistZ / WATER_WAVE_EDGE_BLEND_WIDTH_M, 0.0, 1.0);
  const waveTime = wave.waveSpeedRadPerSec * timeSeconds;
  const blendWavePos =
    borderDistX * wave.waveVectorXZ[0] + borderDistZ * wave.waveVectorXZ[1] - waveTime;
  const blendedSin = lerpScalar(Math.sin(blendWavePos), waveSin, blendAlpha);
  const blendedCos = lerpScalar(Math.cos(blendWavePos), waveCos, blendAlpha);
  return [blendedSin, blendedCos];
}

/**
 *  GerstnerWaveEvaluation::GetWaveOffsetAtPosition (GerstnerWaveEvaluation.cpp:32-55).
 * Note: InPosition is already in LWC Tile Offset space when called from UGerstnerWaterWaves (blendLwcTiles = true),
 * or raw world space when called from physics thread FSolverSafeWaterBodyData (blendLwcTiles = false).
 */
export function getGerstnerWaveOffsetAtPosition(
  wave: CookedGerstnerWave,
  positionXZ: Vec2,
  timeSeconds: number,
  blendLwcTiles = false,
): GerstnerWaveOffsetSample {
  const waveTime = wave.waveSpeedRadPerSec * timeSeconds;
  const wavePosition =
    positionXZ[0] * wave.waveVectorXZ[0] + positionXZ[1] * wave.waveVectorXZ[1] - waveTime;
  let waveSin = Math.sin(wavePosition);
  let waveCos = Math.cos(wavePosition);

  if (blendLwcTiles) {
    [waveSin, waveCos] = blendWaveBetweenLwcTiles(wave, positionXZ, timeSeconds, waveSin, waveCos);
  }

  const offset1DM = -wave.qM * waveSin;
  const offsetM: Vec3 = [
    offset1DM * wave.directionXZ[0],
    waveCos * wave.amplitudeM,
    offset1DM * wave.directionXZ[1],
  ];
  // GerstnerWaveEvaluation.cpp:52 — vertical normal component set to 0.f on CPU to match material accumulation
  const normalContributionYUp: Vec3 = [
    waveSin * wave.wka * wave.directionXZ[0],
    0,
    waveSin * wave.wka * wave.directionXZ[1],
  ];
  return { offsetM, normalContributionYUp, offset1DM };
}

/**  GerstnerWaveEvaluation::GetSimpleWaveOffsetAtPosition (GerstnerWaveEvaluation.cpp:57-71). */
export function getSimpleGerstnerWaveOffsetAtPosition(
  wave: CookedGerstnerWave,
  positionXZ: Vec2,
  timeSeconds: number,
  blendLwcTiles = false,
): number {
  const waveTime = wave.waveSpeedRadPerSec * timeSeconds;
  const wavePosition =
    positionXZ[0] * wave.waveVectorXZ[0] + positionXZ[1] * wave.waveVectorXZ[1] - waveTime;
  let waveCos = Math.cos(wavePosition);
  if (blendLwcTiles) {
    [, waveCos] = blendWaveBetweenLwcTiles(wave, positionXZ, timeSeconds, 0, waveCos);
  }
  return waveCos * wave.amplitudeM;
}

function evaluateTwoSampleSteepWave(
  wave: CookedGerstnerWave,
  positionXZ: Vec2,
  timeSeconds: number,
  firstSample: GerstnerWaveOffsetSample,
  blendLwcTiles: boolean,
): readonly [number, Vec3] {
  // GerstnerWaveEvaluation.cpp:86-123 — two-sample horizontal trochoidal root approximation for Q != 0
  const waveTime = wave.waveSpeedRadPerSec * timeSeconds;
  const position1D =
    positionXZ[0] * wave.waveVectorXZ[0] + positionXZ[1] * wave.waveVectorXZ[1] - waveTime;
  const rawMod = position1D % TWO_PI;
  const mappedPosition1D = position1D >= 0 ? rawMod : TWO_PI - Math.abs(rawMod);
  const onLeftHalf = mappedPosition1D < Math.PI;
  const signedQM = onLeftHalf ? wave.qM : -wave.qM;
  const guessPositionXZ: Vec2 = [
    positionXZ[0] + wave.directionXZ[0] * signedQM,
    positionXZ[1] + wave.directionXZ[1] * signedQM,
  ];

  const secondRaw = getGerstnerWaveOffsetAtPosition(
    wave,
    guessPositionXZ,
    timeSeconds,
    blendLwcTiles,
  );
  let firstHeightM = firstSample.offsetM[1];
  let secondHeightM = secondRaw.offsetM[1];
  let firstOffset1DM = firstSample.offset1DM;
  let secondOffset1DM = secondRaw.offset1DM + signedQM;
  let firstNormal = firstSample.normalContributionYUp;
  let secondNormal = secondRaw.normalContributionYUp;

  if (!onLeftHalf) {
    const tmpHeight = firstHeightM;
    firstHeightM = secondHeightM;
    secondHeightM = tmpHeight;

    const tmpOffset1D = firstOffset1DM;
    firstOffset1DM = secondOffset1DM;
    secondOffset1DM = tmpOffset1D;

    const tmpNormal = firstNormal;
    firstNormal = secondNormal;
    secondNormal = tmpNormal;
  }

  const lerpDenominator = secondOffset1DM - firstOffset1DM;
  const lerpVal = (0 - firstOffset1DM) / (lerpDenominator > 0 ? lerpDenominator : 1);
  const finalHeightM = lerpScalar(firstHeightM, secondHeightM, lerpVal);
  const finalNormal = lerpVec3(firstNormal, secondNormal, lerpVal);
  return [finalHeightM, finalNormal];
}

/**
 *  GerstnerWaveEvaluation::GetWaveHeightAtPosition (GerstnerWaveEvaluation.cpp:73-135)
 * combined with UGerstnerWaterWaves::GetWaveHeightAtPosition (GerstnerWaterWaves.cpp:63-68) when blendLwcTiles = true,
 * or FSolverSafeWaterBodyData::GetWaveHeightAtPosition (WaterBodyTypes.cpp:395-399) when blendLwcTiles = false.
 * Evaluates unattenuated raw wave height and normal in absolute world LWC Tile space.
 */
export function evaluateGerstnerWavesCpuFull(
  waves: readonly CookedGerstnerWave[],
  worldPositionXZ: Vec2,
  timeSeconds: number,
  blendLwcTiles = true,
): GerstnerEvaluation {
  // GerstnerWaterWaves.cpp:66 vs WaterBodyTypes.cpp:398
  const evalPositionXZ = blendLwcTiles ? waterLwcTileOffsetXZ(worldPositionXZ) : worldPositionXZ;
  let waveHeightM = 0;
  let summedNormalX = 0;
  let summedNormalY = 0;
  let summedNormalZ = 0;

  for (const wave of waves) {
    const firstSample = getGerstnerWaveOffsetAtPosition(
      wave,
      evalPositionXZ,
      timeSeconds,
      blendLwcTiles,
    );
    if (wave.qM !== 0) {
      const [steepHeightM, steepNormal] = evaluateTwoSampleSteepWave(
        wave,
        evalPositionXZ,
        timeSeconds,
        firstSample,
        blendLwcTiles,
      );
      waveHeightM += steepHeightM;
      summedNormalX += steepNormal[0];
      summedNormalY += steepNormal[1];
      summedNormalZ += steepNormal[2];
    } else {
      waveHeightM += firstSample.offsetM[1];
      summedNormalX += firstSample.normalContributionYUp[0];
      summedNormalY += firstSample.normalContributionYUp[1];
      summedNormalZ += firstSample.normalContributionYUp[2];
    }
  }

  // GerstnerWaveEvaluation.cpp:131-132 — SummedNormal.Y_up = 1.0f - SummedNormal.Y_up; OutNormal = GetSafeNormal()
  const finalizedY = 1.0 - summedNormalY;
  const normalYUp = getSafeNormalVec3([summedNormalX, finalizedY, summedNormalZ]);
  return { heightM: waveHeightM, normalYUp };
}

/**
 *  GerstnerWaveEvaluation::GetSimpleWaveHeightAtPosition (GerstnerWaveEvaluation.cpp:137-147)
 * & UGerstnerWaterWaves::GetSimpleWaveHeightAtPosition (GerstnerWaterWaves.cpp:70-75, blendLwcTiles = true)
 * & FSolverSafeWaterBodyData::GetSimpleWaveHeightAtPosition (WaterBodyTypes.cpp:401-405, blendLwcTiles = false).
 */
export function evaluateGerstnerWavesCpuSimple(
  waves: readonly CookedGerstnerWave[],
  worldPositionXZ: Vec2,
  timeSeconds: number,
  blendLwcTiles = true,
): number {
  const evalPositionXZ = blendLwcTiles ? waterLwcTileOffsetXZ(worldPositionXZ) : worldPositionXZ;
  let waveHeightM = 0;
  for (const wave of waves) {
    waveHeightM += getSimpleGerstnerWaveOffsetAtPosition(
      wave,
      evalPositionXZ,
      timeSeconds,
      blendLwcTiles,
    );
  }
  return waveHeightM;
}

/**
 *  GerstnerWaveEvaluation::GetWaveAttenuationFactor (GerstnerWaveEvaluation.cpp:149-153).
 * Pure depth dampening formula without multiplying saturate(NumWaves).
 */
export function waterWaveDepthAttenuation(
  waterDepthM: number,
  targetWaveMaskDepthM: number = WATER_WAVE_DEFAULT_TARGET_MASK_DEPTH_M,
): number {
  if (targetWaveMaskDepthM <= 0) return 1.0;
  const strengthCoefficient = Math.exp(-Math.max(waterDepthM, 0.0) / (targetWaveMaskDepthM / 2.0));
  return clampScalar(1.0 - strengthCoefficient, 0.0, 1.0);
}

/**
 *  WaterBody::IsWaveSupported() (WaterBodyComponent.cpp:156-159):
 * Lake, Ocean, and Custom (EWaterBodyType::Transition) support waves; River does not.
 */
export function isWaterBodyWaveSupported(bodyType: WaterBodyType): boolean {
  return bodyType === 'lake' || bodyType === 'ocean' || bodyType === 'custom';
}

/**
 *  WaterBody::GetMaxWaveHeight() (WaterBodyComponent.cpp:2054-2057):
 * (HasWaves() ? GetWaterWaves()->GetMaxWaveHeight() : 0.0f) + MaxWaveHeightOffset
 */
export function waterBodyMaxWaveHeightM(
  bodyType: WaterBodyType,
  waveSet: Pick<CookedGerstnerWaveSet, 'maxWaveHeightM'> | undefined,
  maxWaveHeightOffsetM = 0,
): number {
  const hasWaves = isWaterBodyWaveSupported(bodyType) && waveSet !== undefined;
  const rawMaxM = hasWaves ? waveSet.maxWaveHeightM : 0;
  return rawMaxM + (Number.isFinite(maxWaveHeightOffsetM) ? maxWaveHeightOffsetM : 0);
}

export interface EvaluateWaterBodyWaveInfoInput {
  readonly bodyType: WaterBodyType;
  readonly waveSet: CookedGerstnerWaveSet | undefined;
  readonly worldPositionXZ: Vec2;
  readonly waterDepthM: number;
  readonly referenceTimeSeconds: number;
  readonly targetWaveMaskDepthM?: number;
  readonly maxWaveHeightOffsetM?: number;
  readonly simpleWaves?: boolean;
  /** True for game-thread WaterBody queries; false for physics-thread FSolverSafeWaterBodyData. */
  readonly blendLwcTiles?: boolean;
  readonly initialAttenuationFactor?: number;
  readonly planeNormalYUp?: Vec3;
}

/**
 * Implementation of WaterBody::GetWaveInfoAtPosition (WaterBodyComponent.cpp:2012-2052)
 * and FSolverSafeWaterBodyData::GetWaveInfoAtPosition (WaterBodyTypes.cpp:412-450):
 * - Evaluates unattenuated wave sum first;
 * - Scales Height and MaxHeight by AttenuationFactor outside the wave loop;
 * - Attenuates Normal via Lerp(InOutWaveInfo.Normal, ComputedNormal, AttenuationFactor) with ZERO secondary renormalization.
 */
export function evaluateWaterBodyWaveInfoAtPosition(
  input: EvaluateWaterBodyWaveInfoInput,
): WaterWaveInfo | null {
  if (!isWaterBodyWaveSupported(input.bodyType) || input.waveSet === undefined) {
    return null;
  }
  const targetDepthM = input.targetWaveMaskDepthM ?? WATER_WAVE_DEFAULT_TARGET_MASK_DEPTH_M;
  const maxWaveHeightM = waterBodyMaxWaveHeightM(
    input.bodyType,
    input.waveSet,
    input.maxWaveHeightOffsetM ?? 0,
  );
  const baseNormal = input.planeNormalYUp ?? UP_VECTOR_Y;
  const attenuationFactor =
    (input.initialAttenuationFactor ?? 1.0) *
    waterWaveDepthAttenuation(input.waterDepthM, targetDepthM);

  const waveInfo: WaterWaveInfo = {
    referenceTimeSeconds: input.referenceTimeSeconds,
    attenuationFactor,
    heightM: 0,
    maxHeightM: 0,
    normalYUp: baseNormal,
  };

  if (attenuationFactor > 0.0) {
    waveInfo.maxHeightM = maxWaveHeightM * attenuationFactor;
    const blendLwcTiles = input.blendLwcTiles ?? true;
    let rawWaveHeightM: number;
    if (input.simpleWaves === true) {
      rawWaveHeightM = evaluateGerstnerWavesCpuSimple(
        input.waveSet.waves,
        input.worldPositionXZ,
        input.referenceTimeSeconds,
        blendLwcTiles,
      );
    } else {
      const full = evaluateGerstnerWavesCpuFull(
        input.waveSet.waves,
        input.worldPositionXZ,
        input.referenceTimeSeconds,
        blendLwcTiles,
      );
      rawWaveHeightM = full.heightM;
      // WaterBodyComponent.cpp:2040-2044 — Lerp without re-normalizing
      const lerpedNormal = lerpVec3(waveInfo.normalYUp, full.normalYUp, attenuationFactor);
      const isZero = lerpedNormal[0] === 0 && lerpedNormal[1] === 0 && lerpedNormal[2] === 0;
      if (!isZero) {
        waveInfo.normalYUp = lerpedNormal;
      }
    }
    waveInfo.heightM = rawWaveHeightM * attenuationFactor;
  }

  return waveInfo;
}

export interface WaterWaveUploadBody {
  readonly bodyKey: string;
  readonly bodyType: WaterBodyType;
  /** 1-based GPU WaterBodyIndex (index 0 in waterBodyData is the reserved null entry). */
  readonly bodyRenderIndex?: number;
  readonly waterZoneIndex: number;
  readonly bodyFlags: number;
  readonly targetWaveMaskDepthM: number;
  readonly fixedZHeightM: number;
  readonly fixedWaterDepthM: number;
  readonly maxFlowVelocityMPerSec?: number;
  readonly fixedVelocityMPerSec: Vec3;
  readonly zOffsetM?: number;
  readonly maxWaveHeightOffsetM?: number;
  readonly timeSeconds: number;
  readonly prevTimeSeconds: number;
  readonly waveSet?: CookedGerstnerWaveSet;
}

export interface WaterWaveUploadBodyPlacement {
  readonly bodyKey: string;
  readonly bodyRenderIndex: number;
  readonly waveDataIndex: number;
  readonly numWaves: number;
  readonly effectiveMaxWaveHeightM: number;
}

export interface WaterWaveUploadPlan {
  readonly bodyCount: number;
  readonly totalWaves: number;
  /** 64 bytes (16 x 32-bit words) per WaterBodyData row; row 0 is the zeroed null slot. */
  readonly bodyDataBytes: Uint8Array;
  /** 32 bytes (8 x float32) per deduplicated FGerstnerWaveData entry (at least 1 zeroed row). */
  readonly waveDataBytes: Uint8Array;
  readonly placementsByKey: ReadonlyMap<string, WaterWaveUploadBodyPlacement>;
}

function writeBodyGpuRow(
  intView: Int32Array,
  floatView: Float32Array,
  rowIndex: number,
  body: WaterWaveUploadBody,
  waveDataIndex: number,
  numWaves: number,
  effectiveMaxWaveHeightM: number,
): void {
  const baseWord = rowIndex * 16;
  // header: vec4<i32> (waterZoneIndex, waveDataIndex, numWaves, bodyFlags)
  intView[baseWord + 0] = Math.trunc(body.waterZoneIndex);
  intView[baseWord + 1] = waveDataIndex;
  intView[baseWord + 2] = numWaves;
  intView[baseWord + 3] = Math.trunc(body.bodyFlags);

  // depthsAndHeight: vec4<f32> (targetWaveMaskDepthM, fixedZHeightM, fixedWaterDepthM, maxFlowVelocityMPerSec)
  floatView[baseWord + 4] = body.targetWaveMaskDepthM;
  floatView[baseWord + 5] = body.fixedZHeightM;
  floatView[baseWord + 6] = body.fixedWaterDepthM;
  floatView[baseWord + 7] = body.maxFlowVelocityMPerSec ?? WATER_INFO_MAX_FLOW_VELOCITY_M_PER_SEC;

  // fixedVelocityAndZOffset: vec4<f32> (fixedVelocityX, fixedVelocityY, fixedVelocityZ, zOffsetM)
  floatView[baseWord + 8] = body.fixedVelocityMPerSec[0];
  floatView[baseWord + 9] = body.fixedVelocityMPerSec[1];
  floatView[baseWord + 10] = body.fixedVelocityMPerSec[2];
  floatView[baseWord + 11] = body.zOffsetM ?? 0;

  // timeAndMask: vec4<f32> (timeSeconds, prevTimeSeconds, effectiveMaxWaveHeightM, 0) — ABI-1 (cook.ts:1145)
  floatView[baseWord + 12] = body.timeSeconds;
  floatView[baseWord + 13] = body.prevTimeSeconds;
  floatView[baseWord + 14] = effectiveMaxWaveHeightM;
  floatView[baseWord + 15] = 0;
}

function waveSetDedupKey(waveSet: CookedGerstnerWaveSet): string {
  return `${waveSet.inputDigest}@${waveSet.revision ?? 0}:${waveSet.waves.length}`;
}

/**
 * Implementation of Water view orchestrator::UpdateGPUBuffers WaterBodyData + deduplicated WaveData packing
 * (WaterViewExtension.cpp:225-335).
 */
export function buildWaterWaveUploadPlan(
  bodies: readonly WaterWaveUploadBody[],
): Result<WaterWaveUploadPlan, WaterError> {
  let maxBodyIndex = 0;
  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i];
    if (!body) continue;
    const assigned = body.bodyRenderIndex ?? i + 1;
    if (assigned > maxBodyIndex) maxBodyIndex = assigned;
  }

  const rowCount = Math.max(1, maxBodyIndex + 1);
  const bodyBuffer = new ArrayBuffer(rowCount * WATER_BODY_DATA_STRIDE_BYTES);
  const bodyIntView = new Int32Array(bodyBuffer);
  const bodyFloatView = new Float32Array(bodyBuffer);

  // Row 0 default safety constants
  bodyIntView[0] = -1;
  bodyFloatView[4] = WATER_WAVE_DEFAULT_TARGET_MASK_DEPTH_M;
  bodyFloatView[6] = WATER_WAVE_DEFAULT_FIXED_DEPTH_M;
  bodyFloatView[7] = WATER_INFO_MAX_FLOW_VELOCITY_M_PER_SEC;

  const dedupedWaveOffsets = new Map<string, { readonly start: number; readonly count: number }>();
  const packedWaves: CookedGerstnerWave[] = [];
  const placementsByKey = new Map<string, WaterWaveUploadBodyPlacement>();

  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i];
    if (!body) continue;
    const rowIndex = Math.max(1, Math.trunc(body.bodyRenderIndex ?? i + 1));
    const supportsWaves = isWaterBodyWaveSupported(body.bodyType);
    const waveSet = supportsWaves ? body.waveSet : undefined;

    let waveDataIndex = 0;
    let numWaves = 0;
    if (waveSet !== undefined && waveSet.waves.length > 0) {
      const dedupKey = waveSetDedupKey(waveSet);
      let existing = dedupedWaveOffsets.get(dedupKey);
      if (existing === undefined) {
        const clampedCount = Math.min(waveSet.waves.length, WATER_WAVE_UPLOAD_CAPACITY);
        if (packedWaves.length + clampedCount > WATER_WAVE_UPLOAD_CAPACITY * 16) {
          return err({
            code: 'wave-upload-capacity-exceeded',
            expected: 'deduplicated Gerstner wave buffer within GPU capacity',
            hint: 'share WaterWaveSet assets across bodies with identical spectra',
          });
        }
        const start = packedWaves.length;
        for (let w = 0; w < clampedCount; w++) {
          const wave = waveSet.waves[w];
          if (wave) packedWaves.push(wave);
        }
        existing = { start, count: packedWaves.length - start };
        dedupedWaveOffsets.set(dedupKey, existing);
      }
      waveDataIndex = existing.start;
      numWaves = existing.count;
    }

    const effectiveMaxWaveHeightM = waterBodyMaxWaveHeightM(
      body.bodyType,
      waveSet,
      body.maxWaveHeightOffsetM ?? 0,
    );

    writeBodyGpuRow(
      bodyIntView,
      bodyFloatView,
      rowIndex,
      body,
      waveDataIndex,
      numWaves,
      effectiveMaxWaveHeightM,
    );

    placementsByKey.set(body.bodyKey, {
      bodyKey: body.bodyKey,
      bodyRenderIndex: rowIndex,
      waveDataIndex,
      numWaves,
      effectiveMaxWaveHeightM,
    });
  }

  const waveRowCount = Math.max(1, packedWaves.length);
  const waveBuffer = new ArrayBuffer(waveRowCount * WATER_GERSTNER_WAVE_STRIDE_BYTES);
  const waveFloatView = new Float32Array(waveBuffer);
  for (let i = 0; i < packedWaves.length; i++) {
    const wave = packedWaves[i];
    if (!wave) continue;
    const base = i * 8;
    // WaterViewExtension.cpp:149-161 — FGerstnerWaveData (Direction.xy, WaveLength, Amplitude, Steepness, pad[3])
    waveFloatView[base + 0] = wave.directionXZ[0];
    waveFloatView[base + 1] = wave.directionXZ[1];
    waveFloatView[base + 2] = wave.wavelengthM;
    waveFloatView[base + 3] = wave.amplitudeM;
    waveFloatView[base + 4] = wave.steepness;
    waveFloatView[base + 5] = 0;
    waveFloatView[base + 6] = 0;
    waveFloatView[base + 7] = 0;
  }

  return ok({
    bodyCount: bodies.length,
    totalWaves: packedWaves.length,
    bodyDataBytes: new Uint8Array(bodyBuffer),
    waveDataBytes: new Uint8Array(waveBuffer),
    placementsByKey,
  });
}
