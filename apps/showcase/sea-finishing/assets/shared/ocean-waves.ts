import { evaluateGerstnerWavesCpuFull, waterWaveDepthAttenuation } from '@forgeax/engine/water';
import { GameConfig } from './game-config.ts';
import { groundHeight } from './harbor-navigation.ts';
import { oceanSpectrum } from './native-ocean.ts';

export const GRAVITY = 9.81;

export type OceanWaveSample = {
  readonly heightY: number;
  readonly verticalVel: number;
  readonly slopeX: number;
  readonly slopeZ: number;
};

export type BoatWaveMotion = {
  readonly heaveY: number;
  readonly pitchRad: number;
  readonly rollRad: number;
  readonly chopEnergy: number;
};

export function minimumOceanSurfaceY(waveScale = 1): number {
  return GameConfig.nativeOcean.zone.base_height_m - oceanSpectrum(waveScale).cpu.maxWaveHeightM;
}

/** Match the native WaterInfo depth damping used by WaterBody ocean. */
export function coastalWaveAttenuation(x: number, z: number): number {
  const zone = GameConfig.nativeOcean.zone;
  return waterWaveDepthAttenuation(Math.max(0, zone.base_height_m - groundHeight(x, z)), zone.wave_mask_depth_m);
}

/** The engine's full Gerstner query already evaluates at the displaced world position. */
export function sampleOceanSurface(x: number, z: number, timeSeconds: number, waveScale = 1, includeVelocity = false): OceanWaveSample {
  return sampleAtDepth(x, z, coastalWaveAttenuation(x, z), timeSeconds, waveScale, includeVelocity);
}

/** Only the shore mask is static. The wave displacement is evaluated at the current time. */
export function fixedOceanProbe(x: number, z: number) {
  const attenuation = coastalWaveAttenuation(x, z);
  return (timeSeconds: number, waveScale: number, includeVelocity = false) =>
    sampleAtDepth(x, z, attenuation, timeSeconds, waveScale, includeVelocity);
}

function sampleAtDepth(x: number, z: number, attenuation: number, timeSeconds: number, waveScale: number, includeVelocity: boolean): OceanWaveSample {
  const baseHeightY = GameConfig.nativeOcean.zone.base_height_m;
  if (attenuation === 0) return { heightY: baseHeightY, verticalVel: 0, slopeX: 0, slopeZ: 0 };
  const waveSet = oceanSpectrum(waveScale).cpu;
  const evaluate = (time: number) => evaluateGerstnerWavesCpuFull(waveSet.waves, [x, z], time);
  const surface = evaluate(timeSeconds);
  const dt = 1 / 60;
  const [nx, ny, nz] = surface.normalYUp;
  const normalY = Math.max(0.001, 1 + (ny - 1) * attenuation);
  return {
    heightY: baseHeightY + surface.heightM * attenuation,
    verticalVel: includeVelocity
      ? (evaluate(timeSeconds + dt).heightM - evaluate(timeSeconds - dt).heightM) / (2 * dt) * attenuation
      : 0,
    slopeX: -nx * attenuation / normalY,
    slopeZ: -nz * attenuation / normalY,
  };
}

export const sampleSurfaceUnder = sampleOceanSurface;

export type BoatWaveMotionInput = {
  readonly x: number;
  readonly z: number;
  readonly yawRad: number;
  readonly halfLengthM: number;
  readonly halfBeamM: number;
  readonly timeSeconds: number;
  readonly waveScale?: number;
  readonly heaveGain?: number;
  readonly pitchGain?: number;
  readonly rollGain?: number;
  readonly chopGain?: number;
  readonly maxPitchRad?: number;
  readonly maxRollRad?: number;
};

type BoatFootprint = Pick<BoatWaveMotionInput, 'x' | 'z' | 'yawRad' | 'halfLengthM' | 'halfBeamM'>;

function hullPoints({ x, z, yawRad, halfLengthM, halfBeamM }: BoatFootprint) {
  const sinY = Math.sin(yawRad);
  const cosY = Math.cos(yawRad);
  return [
    [x, z],
    [x + sinY * halfLengthM, z + cosY * halfLengthM],
    [x - sinY * halfLengthM, z - cosY * halfLengthM],
    [x + cosY * halfBeamM, z - sinY * halfBeamM],
    [x - cosY * halfBeamM, z + sinY * halfBeamM],
  ] as const;
}

/** A moored boat keeps the same five horizontal contact points for its entire lifetime. */
export function prepareMooredBoatMotion(footprint: Omit<BoatWaveMotionInput, 'timeSeconds' | 'waveScale'>) {
  const [center, bow, stern, starboard, port] = hullPoints(footprint);
  const atCenter = fixedOceanProbe(...center);
  const atBow = fixedOceanProbe(...bow);
  const atStern = fixedOceanProbe(...stern);
  const atStarboard = fixedOceanProbe(...starboard);
  const atPort = fixedOceanProbe(...port);
  return (timeSeconds: number, waveScale: number, swayScale = 1) => integrateBoatMotion(
    footprint, timeSeconds,
    atCenter(timeSeconds, waveScale, true),
    atBow(timeSeconds, waveScale, true),
    atStern(timeSeconds, waveScale),
    atStarboard(timeSeconds, waveScale, true),
    atPort(timeSeconds, waveScale, true),
    swayScale,
  );
}

export function sampleBoatWaveMotion(input: BoatWaveMotionInput): BoatWaveMotion {
  const { timeSeconds, waveScale = 1 } = input;
  const [center, bow, stern, starboard, port] = hullPoints(input);
  return integrateBoatMotion(
    input, timeSeconds,
    sampleOceanSurface(...center, timeSeconds, waveScale, true),
    sampleOceanSurface(...bow, timeSeconds, waveScale, true),
    sampleOceanSurface(...stern, timeSeconds, waveScale),
    sampleOceanSurface(...starboard, timeSeconds, waveScale, true),
    sampleOceanSurface(...port, timeSeconds, waveScale, true),
  );
}

/** 五点浮筒采样，按海浪高度与垂直速度驱动船身运动。 */
function integrateBoatMotion(
  input: Omit<BoatWaveMotionInput, 'timeSeconds' | 'waveScale'>,
  timeSeconds: number,
  center: OceanWaveSample,
  bow: OceanWaveSample,
  stern: OceanWaveSample,
  starboard: OceanWaveSample,
  port: OceanWaveSample,
  swayScale = 1,
): BoatWaveMotion {
  const {
    x,
    z,
    halfLengthM,
    halfBeamM,
    heaveGain = 1,
    pitchGain = 1,
    rollGain = 1,
    chopGain = 1,
    maxPitchRad = 0.24,
    maxRollRad = 0.28,
  } = input;

  // 五点加权平均垂荡
  const avgHeight = (center.heightY * 2 + bow.heightY + stern.heightY + starboard.heightY + port.heightY) / 6;

  // 波浪斜率几何俯仰与横摇
  const rawPitch = Math.atan2(bow.heightY - stern.heightY, Math.max(0.5, 2 * halfLengthM));
  const rawRoll = Math.atan2(port.heightY - starboard.heightY, Math.max(0.5, 2 * halfBeamM));

  // 拍浪瞬时微震颤：当浪头冲击船艏/船侧（垂直流速大、前后浪高差陡）时产生真实短促船身抖动
  const impactSpeed =
    Math.abs(bow.verticalVel) * 0.45 +
    Math.abs(starboard.verticalVel - port.verticalVel) * 0.35 +
    Math.abs(center.verticalVel) * 0.2;
  const chopEnergy = Math.min(1, impactSpeed * 0.42 * chopGain);
  const shudderY = Math.sin(timeSeconds * 6.8 + x * 0.4) * 0.014 * chopEnergy;
  const shudderPitch = Math.sin(timeSeconds * 5.4 + z * 0.3) * 0.011 * chopEnergy;
  const shudderRoll = Math.cos(timeSeconds * 6.1 - x * 0.25) * 0.016 * chopEnergy;

  const heaveY = avgHeight * (heaveGain * swayScale) + shudderY;
  const pitchRad = Math.max(-maxPitchRad, Math.min(maxPitchRad, rawPitch * (pitchGain * swayScale) + shudderPitch));
  const rollRad = Math.max(-maxRollRad, Math.min(maxRollRad, rawRoll * (rollGain * swayScale) + shudderRoll));

  return { heaveY, pitchRad, rollRad, chopEnergy };
}
