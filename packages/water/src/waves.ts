// Deep-water Gerstner trochoidal wave synthesis, Eulerian height/normal evaluation,
// depth attenuation, and GPU wave-table packing in SI units (m, m/s, m/s^2) and ForgeaX Y-up.
//
// Physics model (Fournier & Reeves 1986; Tessendorf 2001):
//   - Wave number:            k = 2*pi / lambda
//   - Deep-water dispersion:  omega = sqrt(g * k)
//   - Phase:                  theta(x, t) = k * (d . x) - omega * t
//   - Trochoidal motion:      delta_xz = -Q * sin(theta) * d,  delta_y = A * cos(theta)
//   - Analytical surface normal from partial derivatives wrt x and z

import {
  err,
  ok,
  type Result,
  type WaterWaveSetAsset,
  type WaterWaveSetSource,
  type WaterWaveSource,
} from '@forgeax/engine-types';
import type { Vec2, Vec3, WaterBodyType, WaterError } from './contracts.js';
import { clampScalar } from './internal-math.js';

/** Standard SI gravitational acceleration used in deep-water dispersion omega^2 = g * k. */
export const WATER_WAVE_GRAVITY_M_PER_SEC2 = 9.8;

/** Modular world-space coordinate tile span in meters for float32 GPU wave phase stability. */
export const WATER_WAVE_LWC_TILE_LENGTH_M = 20971.52;

/** Half-width in meters of the phase cross-fade band along modular world tile boundaries. */
export const WATER_WAVE_EDGE_BLEND_WIDTH_M = 4.0;

/** Dimensionless slope scaling limit preventing vertical normal inversion on ultra-short ripples. */
export const WATER_WAVE_STEEPNESS_THRESHOLD = 50.0;

/** Default water depth in meters at which deep-water wave attenuation reaches ~86.5%. */
export const WATER_WAVE_DEFAULT_TARGET_MASK_DEPTH_M = 20.48;

/** Default fallback water depth in meters when bathymetry is absent. */
export const WATER_WAVE_DEFAULT_FIXED_DEPTH_M = 5.12;

/** Default dry-ground underground offset in meters below bed height for unpopulated info texels. */
export const WATER_INFO_EMPTY_UNDERGROUND_OFFSET_M = 2.56;

/** Default flow-speed normalization ceiling in m/s for packed river flow textures. */
export const WATER_INFO_MAX_FLOW_VELOCITY_M_PER_SEC = 10.24;

/** Lower amplitude clamp in meters for procedurally generated wave components. */
const MIN_GENERATED_WAVE_AMPLITUDE_M = 1e-6;

/** Maximum number of wave components permitted per wave set on GPU upload. */
export const WATER_WAVE_UPLOAD_CAPACITY = 4096;

/** 64 bytes (4 x vec4) per GPU WaterBodyData storage row. */
export const WATER_BODY_DATA_STRIDE_BYTES = 64;

/** 32 bytes (2 x vec4) per GPU WaterGerstnerWave storage row. */
export const WATER_GERSTNER_WAVE_STRIDE_BYTES = 32;

const TWO_PI = Math.PI * 2.0;
const DEG_TO_RAD = Math.PI / 180.0;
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

/** Configuration parameters for procedural multi-octave Gerstner wave generation in SI meters. */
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

/** Open-ocean procedural wave defaults with gentler short-wave steepness. */
export const GERSTNER_WAVES_OCEAN_GENERATOR_DEFAULTS: SimpleGerstnerWaveGeneratorConfig =
  Object.freeze({
    ...SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS,
    smallWaveSteepness: 0.1,
    largeWaveSteepness: 0.2,
  });

/** Precomputed single trochoidal Gerstner wave component in SI units. */
export interface CookedGerstnerWave {
  readonly directionXZ: Vec2;
  readonly wavelengthM: number;
  readonly amplitudeM: number;
  readonly steepness: number;
  /** Spatial angular wave number k = 2*pi / wavelength (rad/m). */
  readonly dispersionRadPerM: number;
  readonly waveVectorXZ: Vec2;
  /** Deep-water angular frequency omega = sqrt(g * k) (rad/s). */
  readonly waveSpeedRadPerSec: number;
  /** Dimensionless wave slope k * A. */
  readonly wka: number;
  /** Horizontal orbital radius Q = steepness / k (m), zero when amplitude is zero. */
  readonly qM: number;
  readonly phaseOffsetRad: number;
}

/** Precomputed Gerstner wave spectrum and vertical amplitude envelope. */
export interface CookedGerstnerWaveSet {
  readonly inputDigest: string;
  readonly waves: readonly CookedGerstnerWave[];
  readonly maxWaveHeightM: number;
  readonly timeSource: 'fixed-step' | 'scene-clock';
  readonly revision?: number;
}

/** Evaluated water surface wave displacement and normal sample in SI meters and Y-up. */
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

/**
 * Deterministic 32-bit seeded Mulberry32 PRNG for reproducible procedural wave generation.
 */
export class DeterministicWaveRng {
  private readonly initialSeed: number;
  private state: number;

  constructor(seed = 0) {
    this.initialSeed = Math.trunc(seed) >>> 0;
    this.state = this.initialSeed;
  }

  reset(): void {
    this.state = this.initialSeed;
  }

  /** Returns a uniform pseudo-random float in [0, 1). */
  nextUnit(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 0x100000000;
  }

  /** Returns a uniform pseudo-random float in [minValue, maxValue). */
  nextRange(minValue: number, maxValue: number): number {
    return minValue + (maxValue - minValue) * this.nextUnit();
  }
}

function lerpScalar(startValue: number, endValue: number, t: number): number {
  return startValue + (endValue - startValue) * t;
}

function lerpVec3(startVec: Vec3, endVec: Vec3, t: number): Vec3 {
  return [
    lerpScalar(startVec[0], endVec[0], t),
    lerpScalar(startVec[1], endVec[1], t),
    lerpScalar(startVec[2], endVec[2], t),
  ];
}

function getSafeNormalVec3(vec: Vec3): Vec3 {
  const lengthSq = vec[0] * vec[0] + vec[1] * vec[1] + vec[2] * vec[2];
  if (lengthSq <= 1e-16) {
    return UP_VECTOR_Y;
  }
  const invLen = 1.0 / Math.sqrt(lengthSq);
  return [vec[0] * invLen, vec[1] * invLen, vec[2] * invLen];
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
    Math.hypot(dir[0], dir[1]) <= 0.0
  ) {
    return false;
  }
  return (
    typeof candidate.wavelengthM === 'number' &&
    Number.isFinite(candidate.wavelengthM) &&
    candidate.wavelengthM > 0.0 &&
    typeof candidate.amplitudeM === 'number' &&
    Number.isFinite(candidate.amplitudeM) &&
    candidate.amplitudeM >= 0.0 &&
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
  if (resolved.wavelengthMinM <= 0.0) {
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
  if (resolved.amplitudeMinM < 0.0) {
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
    if (resolved[key] < 0.0) {
      return `waveSource.generatorConfig.${key} (${resolved[key]}) must be >= 0`;
    }
  }
  return undefined;
}

/** Returns the first failing SimpleGerstnerWaveGeneratorConfig constraint, or undefined when valid. */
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
 * Generates a deterministic directional spectrum of Gerstner waves spanning from
 * long dominant swells down to short wind chop with power-law falloff curves.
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
  const rng = new DeterministicWaveRng(waveSource.seed ?? 0);
  const numWaves = config.count;
  const outWaves: WaterWaveSource[] = [];

  for (let i = 0; i < numWaves; i++) {
    const jitter = rng.nextRange(-config.randomness / numWaves, config.randomness / numWaves);
    const alpha = clampScalar(1.0 - i / numWaves + jitter, 0.0, 1.0);

    let angleDeg = config.windAngleDegrees;
    if (i > 0) {
      angleDeg += rng.nextRange(
        -config.directionAngularSpreadDegrees,
        config.directionAngularSpreadDegrees,
      );
    }
    const angleRad = angleDeg * DEG_TO_RAD;
    const directionXZ: Vec2 = Object.freeze([Math.cos(angleRad), Math.sin(angleRad)]);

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

/** Upper bound on total vertical wave crest height as the sum of positive component amplitudes. */
export function waterWaveAmplitudeBound(
  waves: readonly Pick<WaterWaveSource, 'amplitudeM'>[],
): number {
  let maxWaveHeightM = 0.0;
  for (const wave of waves) {
    if (Number.isFinite(wave.amplitudeM) && wave.amplitudeM > 0.0) {
      maxWaveHeightM += wave.amplitudeM;
    }
  }
  return maxWaveHeightM;
}

/** Derives deep-water dispersion kinematics (k, omega, kA, orbital radius Q) for a wave component. */
export function recomputeGerstnerWave(source: WaterWaveSource): CookedGerstnerWave {
  const directionXZ = normalizeDirectionXZ(source.directionXZ);
  const wavelengthM = Math.max(source.wavelengthM, 1e-6);
  const amplitudeM = Math.max(source.amplitudeM, 0.0);
  const steepness = source.steepness;
  const dispersionRadPerM = TWO_PI / wavelengthM;
  const waveVectorXZ: Vec2 = Object.freeze([
    directionXZ[0] * dispersionRadPerM,
    directionXZ[1] * dispersionRadPerM,
  ]);
  const waveSpeedRadPerSec = Math.sqrt(dispersionRadPerM * WATER_WAVE_GRAVITY_M_PER_SEC2);
  const wka = amplitudeM * dispersionRadPerM;
  const qM = amplitudeM > 0.0 && wka > 0.0 ? amplitudeM * (steepness / wka) : 0.0;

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
    phaseOffsetRad: 0.0,
  });
}

/** Precomputes all wave components and vertical amplitude bounds for a wave set asset. */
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

/** Computes the integer modular world tile index for a scalar coordinate in meters. */
export function waterWorldTileIndexM(valueM: number): number {
  return Math.floor(valueM / WATER_WAVE_LWC_TILE_LENGTH_M + 0.5);
}

/** Wraps a scalar coordinate into the centered tile interval [-tile/2, +tile/2). */
export function waterWorldTileOffsetM(valueM: number): number {
  const tile = waterWorldTileIndexM(valueM);
  return valueM - tile * WATER_WAVE_LWC_TILE_LENGTH_M;
}

/** Wraps horizontal world XZ coordinates into centered modular tile space for float32 precision. */
export function waterWorldTileOffsetXZ(worldXZ: Vec2): Vec2 {
  return [waterWorldTileOffsetM(worldXZ[0]), waterWorldTileOffsetM(worldXZ[1])];
}

/**
 * Smoothly cross-fades wave trigonometric phase over WATER_WAVE_EDGE_BLEND_WIDTH_M near
 * modular world tile seams so wave crests remain continuous across wrap boundaries.
 */
function blendWaveAcrossWorldTileBoundary(
  wave: CookedGerstnerWave,
  tileLocalXZ: Vec2,
  timeSeconds: number,
  waveSin: number,
  waveCos: number,
): readonly [number, number] {
  const halfTileM = WATER_WAVE_LWC_TILE_LENGTH_M * 0.5;
  const borderDistX = halfTileM - Math.abs(tileLocalXZ[0]);
  const borderDistZ = halfTileM - Math.abs(tileLocalXZ[1]);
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
  const seamPhase =
    borderDistX * wave.waveVectorXZ[0] + borderDistZ * wave.waveVectorXZ[1] - waveTime;
  return [
    lerpScalar(Math.sin(seamPhase), waveSin, blendAlpha),
    lerpScalar(Math.cos(seamPhase), waveCos, blendAlpha),
  ];
}

/**
 * Evaluates a single trochoidal Gerstner wave displacement and horizontal normal gradient
 * at a 2D horizontal coordinate (in world space or wrapped tile space).
 */
export function getGerstnerWaveOffsetAtPosition(
  wave: CookedGerstnerWave,
  positionXZ: Vec2,
  timeSeconds: number,
  wrapWorldTiles = false,
): GerstnerWaveOffsetSample {
  const phase =
    positionXZ[0] * wave.waveVectorXZ[0] +
    positionXZ[1] * wave.waveVectorXZ[1] -
    wave.waveSpeedRadPerSec * timeSeconds;
  let waveSin = Math.sin(phase);
  let waveCos = Math.cos(phase);

  if (wrapWorldTiles) {
    [waveSin, waveCos] = blendWaveAcrossWorldTileBoundary(
      wave,
      positionXZ,
      timeSeconds,
      waveSin,
      waveCos,
    );
  }

  const offset1DM = -wave.qM * waveSin;
  const offsetM: Vec3 = [
    offset1DM * wave.directionXZ[0],
    waveCos * wave.amplitudeM,
    offset1DM * wave.directionXZ[1],
  ];
  const normalContributionYUp: Vec3 = [
    waveSin * wave.wka * wave.directionXZ[0],
    0.0,
    waveSin * wave.wka * wave.directionXZ[1],
  ];
  return { offsetM, normalContributionYUp, offset1DM };
}

/** Evaluates only the vertical cosine displacement of a single wave component. */
export function getSimpleGerstnerWaveOffsetAtPosition(
  wave: CookedGerstnerWave,
  positionXZ: Vec2,
  timeSeconds: number,
  wrapWorldTiles = false,
): number {
  const phase =
    positionXZ[0] * wave.waveVectorXZ[0] +
    positionXZ[1] * wave.waveVectorXZ[1] -
    wave.waveSpeedRadPerSec * timeSeconds;
  let waveCos = Math.cos(phase);
  if (wrapWorldTiles) {
    [, waveCos] = blendWaveAcrossWorldTileBoundary(wave, positionXZ, timeSeconds, 0.0, waveCos);
  }
  return waveCos * wave.amplitudeM;
}

/**
 * Two-sample secant inversion solving for the Eulerian surface height y(x, z) of a steep
 * trochoidal Gerstner wave whose Lagrangian surface shifts horizontally by -Q*sin(theta)*d.
 */
function invertTrochoidalHorizontalOffset(
  wave: CookedGerstnerWave,
  positionXZ: Vec2,
  timeSeconds: number,
  firstSample: GerstnerWaveOffsetSample,
  wrapWorldTiles: boolean,
): readonly [number, Vec3] {
  const phase =
    positionXZ[0] * wave.waveVectorXZ[0] +
    positionXZ[1] * wave.waveVectorXZ[1] -
    wave.waveSpeedRadPerSec * timeSeconds;
  const rawMod = phase % TWO_PI;
  const wrappedPhase = phase >= 0.0 ? rawMod : TWO_PI - Math.abs(rawMod);
  const onRisingSlope = wrappedPhase < Math.PI;
  const signedShiftM = onRisingSlope ? wave.qM : -wave.qM;

  const probeXZ: Vec2 = [
    positionXZ[0] + wave.directionXZ[0] * signedShiftM,
    positionXZ[1] + wave.directionXZ[1] * signedShiftM,
  ];
  const secondSample = getGerstnerWaveOffsetAtPosition(wave, probeXZ, timeSeconds, wrapWorldTiles);

  let h0 = firstSample.offsetM[1];
  let h1 = secondSample.offsetM[1];
  let u0 = firstSample.offset1DM;
  let u1 = secondSample.offset1DM + signedShiftM;
  let n0 = firstSample.normalContributionYUp;
  let n1 = secondSample.normalContributionYUp;

  if (!onRisingSlope) {
    [h0, h1] = [h1, h0];
    [u0, u1] = [u1, u0];
    [n0, n1] = [n1, n0];
  }

  const span = u1 - u0;
  const t = -u0 / (span > 0.0 ? span : 1.0);
  return [lerpScalar(h0, h1, t), lerpVec3(n0, n1, t)];
}

/**
 * Evaluates full trochoidal Gerstner wave height and Y-up surface normal by summing
 * horizontal-inversion contributions across all active wave components.
 */
export function evaluateGerstnerWavesCpuFull(
  waves: readonly CookedGerstnerWave[],
  worldPositionXZ: Vec2,
  timeSeconds: number,
  wrapWorldTiles = true,
): GerstnerEvaluation {
  const evalXZ = wrapWorldTiles ? waterWorldTileOffsetXZ(worldPositionXZ) : worldPositionXZ;
  let totalHeightM = 0.0;
  let sumNX = 0.0;
  let sumNY = 0.0;
  let sumNZ = 0.0;

  for (const wave of waves) {
    const baseSample = getGerstnerWaveOffsetAtPosition(wave, evalXZ, timeSeconds, wrapWorldTiles);
    if (wave.qM !== 0.0) {
      const [steepHeightM, steepNormal] = invertTrochoidalHorizontalOffset(
        wave,
        evalXZ,
        timeSeconds,
        baseSample,
        wrapWorldTiles,
      );
      totalHeightM += steepHeightM;
      sumNX += steepNormal[0];
      sumNY += steepNormal[1];
      sumNZ += steepNormal[2];
    } else {
      totalHeightM += baseSample.offsetM[1];
      sumNX += baseSample.normalContributionYUp[0];
      sumNY += baseSample.normalContributionYUp[1];
      sumNZ += baseSample.normalContributionYUp[2];
    }
  }

  const normalYUp = getSafeNormalVec3([sumNX, 1.0 - sumNY, sumNZ]);
  return { heightM: totalHeightM, normalYUp };
}

/** Evaluates linear superposition of vertical cosine wave heights without horizontal inversion. */
export function evaluateGerstnerWavesCpuSimple(
  waves: readonly CookedGerstnerWave[],
  worldPositionXZ: Vec2,
  timeSeconds: number,
  wrapWorldTiles = true,
): number {
  const evalXZ = wrapWorldTiles ? waterWorldTileOffsetXZ(worldPositionXZ) : worldPositionXZ;
  let totalHeightM = 0.0;
  for (const wave of waves) {
    totalHeightM += getSimpleGerstnerWaveOffsetAtPosition(
      wave,
      evalXZ,
      timeSeconds,
      wrapWorldTiles,
    );
  }
  return totalHeightM;
}

/**
 * Exponential shoaling attenuation factor in [0, 1] suppressing waves in shallow water:
 *   attenuation(d) = clamp(1 - exp(-max(d, 0) / (d_mask / 2)), 0, 1)
 */
export function waterWaveDepthAttenuation(
  waterDepthM: number,
  targetWaveMaskDepthM: number = WATER_WAVE_DEFAULT_TARGET_MASK_DEPTH_M,
): number {
  if (targetWaveMaskDepthM <= 0.0) return 1.0;
  const decay = Math.exp(-Math.max(waterDepthM, 0.0) / (targetWaveMaskDepthM * 0.5));
  return clampScalar(1.0 - decay, 0.0, 1.0);
}

/** Returns true for water body types that participate in Gerstner wave displacement. */
export function isWaterBodyWaveSupported(bodyType: WaterBodyType): boolean {
  return bodyType === 'lake' || bodyType === 'ocean' || bodyType === 'custom';
}

/** Computes total vertical wave amplitude envelope including any body-level height offset. */
export function waterBodyMaxWaveHeightM(
  bodyType: WaterBodyType,
  waveSet: Pick<CookedGerstnerWaveSet, 'maxWaveHeightM'> | undefined,
  maxWaveHeightOffsetM = 0.0,
): number {
  const hasWaves = isWaterBodyWaveSupported(bodyType) && waveSet !== undefined;
  const rawMaxM = hasWaves ? waveSet.maxWaveHeightM : 0.0;
  return rawMaxM + (Number.isFinite(maxWaveHeightOffsetM) ? maxWaveHeightOffsetM : 0.0);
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
  /** When true, wraps evaluation coordinates into modular world tiles matching GPU wave shaders. */
  readonly blendLwcTiles?: boolean;
  readonly initialAttenuationFactor?: number;
  readonly planeNormalYUp?: Vec3;
}

/**
 * Evaluates depth-attenuated wave height, maximum envelope, and blended normal for a water body.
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
    input.maxWaveHeightOffsetM ?? 0.0,
  );
  const baseNormal = input.planeNormalYUp ?? UP_VECTOR_Y;
  const attenuationFactor =
    (input.initialAttenuationFactor ?? 1.0) *
    waterWaveDepthAttenuation(input.waterDepthM, targetDepthM);

  const waveInfo: WaterWaveInfo = {
    referenceTimeSeconds: input.referenceTimeSeconds,
    attenuationFactor,
    heightM: 0.0,
    maxHeightM: 0.0,
    normalYUp: baseNormal,
  };

  if (attenuationFactor > 0.0) {
    waveInfo.maxHeightM = maxWaveHeightM * attenuationFactor;
    const wrapWorldTiles = input.blendLwcTiles ?? true;
    let rawHeightM: number;
    if (input.simpleWaves === true) {
      rawHeightM = evaluateGerstnerWavesCpuSimple(
        input.waveSet.waves,
        input.worldPositionXZ,
        input.referenceTimeSeconds,
        wrapWorldTiles,
      );
    } else {
      const full = evaluateGerstnerWavesCpuFull(
        input.waveSet.waves,
        input.worldPositionXZ,
        input.referenceTimeSeconds,
        wrapWorldTiles,
      );
      rawHeightM = full.heightM;
      const blendedNormal = lerpVec3(waveInfo.normalYUp, full.normalYUp, attenuationFactor);
      if (blendedNormal[0] !== 0.0 || blendedNormal[1] !== 0.0 || blendedNormal[2] !== 0.0) {
        waveInfo.normalYUp = blendedNormal;
      }
    }
    waveInfo.heightM = rawHeightM * attenuationFactor;
  }

  return waveInfo;
}

export interface WaterWaveUploadBody {
  readonly bodyKey: string;
  readonly bodyType: WaterBodyType;
  /** 1-based GPU waterBodyData index (row 0 is reserved for safe fallback defaults). */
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
  /** 64 bytes (16 x 32-bit words) per WaterBodyData row; row 0 is the sentinel null slot. */
  readonly bodyDataBytes: Uint8Array;
  /** 32 bytes (8 x float32) per deduplicated wave component (at least 1 zeroed row). */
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
  const base = rowIndex * 16;
  // header: vec4<i32> (waterZoneIndex, waveDataIndex, numWaves, bodyFlags)
  intView[base + 0] = Math.trunc(body.waterZoneIndex);
  intView[base + 1] = waveDataIndex;
  intView[base + 2] = numWaves;
  intView[base + 3] = Math.trunc(body.bodyFlags);

  // depthsAndHeight: vec4<f32> (targetWaveMaskDepthM, fixedZHeightM, fixedWaterDepthM, maxFlowVelocityMPerSec)
  floatView[base + 4] = body.targetWaveMaskDepthM;
  floatView[base + 5] = body.fixedZHeightM;
  floatView[base + 6] = body.fixedWaterDepthM;
  floatView[base + 7] = body.maxFlowVelocityMPerSec ?? WATER_INFO_MAX_FLOW_VELOCITY_M_PER_SEC;

  // fixedVelocityAndZOffset: vec4<f32> (fixedVelocityX, fixedVelocityY, fixedVelocityZ, zOffsetM)
  floatView[base + 8] = body.fixedVelocityMPerSec[0];
  floatView[base + 9] = body.fixedVelocityMPerSec[1];
  floatView[base + 10] = body.fixedVelocityMPerSec[2];
  floatView[base + 11] = body.zOffsetM ?? 0.0;

  // timeAndMask: vec4<f32> (timeSeconds, prevTimeSeconds, effectiveMaxWaveHeightM, 0)
  floatView[base + 12] = body.timeSeconds;
  floatView[base + 13] = body.prevTimeSeconds;
  floatView[base + 14] = effectiveMaxWaveHeightM;
  floatView[base + 15] = 0.0;
}

function waveSetDedupKey(waveSet: CookedGerstnerWaveSet): string {
  return `${waveSet.inputDigest}@${waveSet.revision ?? 0}:${waveSet.waves.length}`;
}

/**
 * Packs per-body GPU descriptor rows and a deduplicated Gerstner wave spectrum buffer.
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

  // Row 0 sentinel defaults when shaders index body 0.
  bodyIntView[0] = -1;
  bodyFloatView[4] = WATER_WAVE_DEFAULT_TARGET_MASK_DEPTH_M;
  bodyFloatView[6] = WATER_WAVE_DEFAULT_FIXED_DEPTH_M;
  bodyFloatView[7] = WATER_INFO_MAX_FLOW_VELOCITY_M_PER_SEC;

  const dedupedRanges = new Map<string, { readonly start: number; readonly count: number }>();
  const packedWaves: CookedGerstnerWave[] = [];
  const placementsByKey = new Map<string, WaterWaveUploadBodyPlacement>();

  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i];
    if (!body) continue;
    const rowIndex = Math.max(1, Math.trunc(body.bodyRenderIndex ?? i + 1));
    const waveSet = isWaterBodyWaveSupported(body.bodyType) ? body.waveSet : undefined;

    let waveDataIndex = 0;
    let numWaves = 0;
    if (waveSet !== undefined && waveSet.waves.length > 0) {
      const key = waveSetDedupKey(waveSet);
      let range = dedupedRanges.get(key);
      if (range === undefined) {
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
        range = { start, count: packedWaves.length - start };
        dedupedRanges.set(key, range);
      }
      waveDataIndex = range.start;
      numWaves = range.count;
    }

    const effectiveMaxWaveHeightM = waterBodyMaxWaveHeightM(
      body.bodyType,
      waveSet,
      body.maxWaveHeightOffsetM ?? 0.0,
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
    // Packed 32B wave row: (directionX, directionZ, wavelengthM, amplitudeM, steepness, 0, 0, 0)
    waveFloatView[base + 0] = wave.directionXZ[0];
    waveFloatView[base + 1] = wave.directionXZ[1];
    waveFloatView[base + 2] = wave.wavelengthM;
    waveFloatView[base + 3] = wave.amplitudeM;
    waveFloatView[base + 4] = wave.steepness;
    waveFloatView[base + 5] = 0.0;
    waveFloatView[base + 6] = 0.0;
    waveFloatView[base + 7] = 0.0;
  }

  return ok({
    bodyCount: bodies.length,
    totalWaves: packedWaves.length,
    bodyDataBytes: new Uint8Array(bodyBuffer),
    waveDataBytes: new Uint8Array(waveBuffer),
    placementsByKey,
  });
}
