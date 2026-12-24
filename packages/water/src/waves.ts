// Gerstner wave dispersion cooking, CPU/GPU surface evaluation, and compact GPU upload packing
// aligned with UE 5.8 GerstnerWaterWaves.cpp, GerstnerWaveEvaluation.cpp & WaterViewExtension.cpp.
import {
  err,
  ok,
  type Result,
  WATER_BODY_DEFAULT_FIXED_WATER_DEPTH_M,
} from '@forgeax/engine-types';
import { resolveWaterSplinePoints } from './body-spline.js';
import type {
  Vec2,
  Vec3,
  WaterBakedQueryGrid,
  WaterBodyAsset,
  WaterBodySnapshot,
  WaterDependencySnapshot,
  WaterError,
  WaterWaveSetAsset,
  WaterWaveSource,
} from './contracts.js';
import { transformPoint, vecNormalize } from './mesh-transforms.js';
import {
  asRecord,
  finite,
  finiteVec,
  gpuFinite,
  gpuPositive,
  nonnegative,
  positive,
  u32,
} from './validation-schema.js';

export const WATER_WAVE_GRAVITY_M_PER_SEC2 = 9.8;
export const WATER_WAVE_EDGE_BLEND_WIDTH_M = 4;
export const WATER_WAVE_LWC_TILE_LENGTH_M = 20971.52;
export const WATER_WAVE_UPLOAD_CAPACITY = 4096;
export const WATER_BODY_DATA_STRIDE_BYTES = 128;
export const WATER_GERSTNER_WAVE_STRIDE_BYTES = 48;
export const WATER_BAKED_DESCRIPTOR_STRIDE_BYTES = 48;

const EMPTY_DIGEST = '0'.repeat(64);
const EMPTY_WAVES: readonly CookedGerstnerWave[] = Object.freeze([]);
const HEIGHT_KIND_CODE = { fixed: 0, 'water-info': 1, baked: 2 } as const;

export type WaterBodyHeightSourceMode =
  | Readonly<{ kind: 'fixed' }>
  | Readonly<{ kind: 'water-info'; zoneIndex: number; slice: number }>
  | Readonly<{ kind: 'baked'; zoneIndex: number; slice: number }>;

export type WaterBodyHeightSource = WaterBodyHeightSourceMode &
  Readonly<{ fixedHeightM: number; fixedDepthM: number; fixedVelocityXZ: Vec2 }>;

export interface CookedGerstnerWave {
  readonly directionXZ: Vec2;
  readonly amplitudeM: number;
  readonly wavelengthM: number;
  readonly steepness: number;
  readonly kPerM: number;
  readonly omegaPerSec: number;
  readonly gpuQ: number;
  readonly cpuQM: number;
  readonly maxHeightM: number;
}

export interface CookedGerstnerWaveSet {
  readonly inputDigest: string;
  readonly waves: readonly CookedGerstnerWave[];
  readonly depthMaskM: number;
  readonly maxWaveHeightM: number;
  readonly timeSource: WaterWaveSetAsset['timeSource'];
}

export interface WaterWaveUploadBody {
  readonly worldId: number;
  readonly worldIdentity: string;
  readonly bodyGuid: string;
  readonly waveSetGuid?: string;
  readonly bodyGeneration: number;
  readonly zoneGeneration: number;
  readonly waveSet: CookedGerstnerWaveSet;
  readonly timeSeconds: number;
  readonly previousTimeSeconds: number;
  readonly baseHeightM: number;
  readonly tileOriginWorldXZ: Vec2;
  readonly tileLengthM: number;
  readonly heightSource: WaterBodyHeightSource;
  readonly dynamicBoundsCenterExtentXZ?: readonly [number, number, number, number];
  readonly supportsWaves: boolean;
  readonly usesFlatSurfaceHeight: boolean;
  readonly meshEdgeOverlayEnabled: boolean;
  readonly bakedGrid?: WaterBakedQueryGrid;
}

export interface WaterWaveUploadSnapshotContext {
  readonly worldId: number;
  readonly worldIdentity: string;
  readonly timeSeconds: number;
  readonly previousTimeSeconds: number;
  readonly heightSource: WaterBodyHeightSourceMode;
  readonly dynamicBoundsCenterExtentXZ?: readonly [number, number, number, number];
  readonly meshEdgeOverlayEnabled?: boolean;
  readonly bakedGrid?: WaterBakedQueryGrid;
  readonly tileOriginWorldXZ?: Vec2;
}

export interface GerstnerEvaluation {
  readonly displacementM: Vec3;
  readonly normalYUp: Vec3;
  readonly velocityMPerSec: Vec3;
}

export interface GerstnerEvaluationInput {
  readonly waves: readonly CookedGerstnerWave[];
  readonly positionXZ: Vec2;
  readonly timeSeconds: number;
  readonly depthM: number;
  readonly depthMaskM: number;
}

export interface WaterBodyData {
  readonly firstWave: number;
  readonly waveCount: number;
  readonly bodyGeneration: number;
  readonly flags: number;
  readonly timeSeconds: number;
  readonly previousTimeSeconds: number;
  readonly depthMaskM: number;
  readonly maxWaveHeightM: number;
  readonly tileOriginHighXZ: Vec2;
  readonly tileOriginLowXZ: Vec2;
  readonly tileLengthM: number;
  readonly edgeBlendWidthM: number;
  readonly baseHeightM: number;
  readonly heightSource: WaterBodyHeightSource;
  readonly dynamicBoundsCenterExtentXZ?: readonly [number, number, number, number];
}

export interface WaterBakedUploadSource {
  readonly bodyIndex: number;
  readonly worldIdentity: string;
  readonly bodyGuid: string;
  readonly bodyGeneration: number;
  readonly zoneGeneration: number;
  readonly descriptorRange: readonly [number, number];
  readonly sampleRange: readonly [number, number];
}

export function waterBodyOwnerKey(
  worldIdentity: string,
  bodyGuid: string,
  bodyGeneration: number,
  zoneGeneration: number,
): string {
  if (!worldIdentity || !bodyGuid || !u32(bodyGeneration) || !u32(zoneGeneration)) {
    throw new RangeError(
      'Water body owner keys require stable World identity and unsigned body/Zone generations',
    );
  }
  return JSON.stringify([worldIdentity, bodyGuid, bodyGeneration, zoneGeneration]);
}

function invalidWaveSource(
  expected: string,
  hint: string,
  detail?: unknown,
): Result<never, WaterError> {
  return err({
    code: 'invalid-source',
    expected,
    hint,
    ...(detail === undefined ? {} : { detail }),
  });
}

function localSurfaceHeightM(
  asset: Pick<WaterBodyAsset, 'baseHeightM' | 'type' | 'heightOffsetM'>,
): number {
  return asset.baseHeightM + (asset.type === 'ocean' ? (asset.heightOffsetM ?? 0) : 0);
}

export function waterBodyWaveOriginXZ(
  snapshot: Pick<WaterBodySnapshot, 'asset' | 'worldMatrixM'>,
): Vec2 {
  const localY = localSurfaceHeightM(snapshot.asset);
  const m = snapshot.worldMatrixM;
  return [(m[4] ?? 0) * localY + (m[12] ?? 0), (m[6] ?? 0) * localY + (m[14] ?? 0)];
}

export function validWaterWaveSource(value: unknown): value is WaterWaveSource {
  const record = asRecord(value);
  return Boolean(
    record &&
      finiteVec(record.directionXZ, 2) &&
      Math.hypot(Number(record.directionXZ[0]), Number(record.directionXZ[1])) > 0 &&
      positive(record.wavelengthM) &&
      nonnegative(record.amplitudeM) &&
      finite(record.steepness),
  );
}

export function waterWaveAmplitudeBound(waves: readonly WaterWaveSource[]): number {
  let sum = 0;
  for (const wave of waves) sum += wave.amplitudeM;
  return sum;
}

function validCookedWave(wave: CookedGerstnerWave): boolean {
  return (
    finiteVec(wave.directionXZ, 2) &&
    Math.hypot(wave.directionXZ[0], wave.directionXZ[1]) > 0 &&
    nonnegative(wave.amplitudeM) &&
    positive(wave.wavelengthM) &&
    finite(wave.steepness) &&
    positive(wave.kPerM) &&
    positive(wave.omegaPerSec) &&
    finite(wave.gpuQ) &&
    finite(wave.cpuQM) &&
    nonnegative(wave.maxHeightM)
  );
}

/** UE 5.8 FGerstnerWave::Recompute deep-water dispersion in meters (g = 9.8 m/s^2). */
function cookSingleWave(wave: WaterWaveSource): CookedGerstnerWave | undefined {
  if (!validWaterWaveSource(wave)) return undefined;
  const dirLen = Math.hypot(wave.directionXZ[0], wave.directionXZ[1]);
  if (!positive(dirLen)) return undefined;
  const kPerM = (Math.PI * 2) / wave.wavelengthM;
  const cooked: CookedGerstnerWave = {
    directionXZ: [wave.directionXZ[0] / dirLen, wave.directionXZ[1] / dirLen],
    amplitudeM: wave.amplitudeM,
    wavelengthM: wave.wavelengthM,
    steepness: wave.steepness,
    kPerM,
    omegaPerSec: Math.sqrt(kPerM * WATER_WAVE_GRAVITY_M_PER_SEC2),
    gpuQ: wave.amplitudeM === 0 ? 0 : wave.steepness / (wave.amplitudeM * kPerM),
    cpuQM: wave.steepness / kPerM,
    maxHeightM: wave.amplitudeM,
  };
  return validCookedWave(cooked) ? Object.freeze(cooked) : undefined;
}

export function cookGerstnerWaveSet(
  asset: WaterWaveSetAsset,
): Result<CookedGerstnerWaveSet, WaterError> {
  if (
    asset.kind !== 'water-wave-set' ||
    !Array.isArray(asset.waves) ||
    asset.waves.length === 0 ||
    !nonnegative(asset.depthMaskM) ||
    !nonnegative(asset.maxWaveHeightM) ||
    !asset.inputDigest
  ) {
    return invalidWaveSource(
      'a non-empty admitted WaterWaveSet asset',
      'cook and validate the WaveSet',
    );
  }
  const cookedWaves: CookedGerstnerWave[] = [];
  for (const rawWave of asset.waves) {
    const cooked = cookSingleWave(rawWave);
    if (!cooked) {
      return invalidWaveSource(
        'finite waves with positive wavelength and non-zero direction',
        'repair the WaveSet',
      );
    }
    cookedWaves.push(cooked);
  }
  const amplitudeBoundM = waterWaveAmplitudeBound(cookedWaves);
  if (asset.maxWaveHeightM < amplitudeBoundM) {
    return invalidWaveSource(
      'maxWaveHeightM at least the sum of wave amplitudes',
      'increase maxWaveHeightM',
      { amplitudeBoundM, authoredMaxWaveHeightM: asset.maxWaveHeightM },
    );
  }
  return ok(
    Object.freeze({
      inputDigest: asset.inputDigest,
      waves: Object.freeze(cookedWaves),
      depthMaskM: asset.depthMaskM,
      maxWaveHeightM: asset.maxWaveHeightM,
      timeSource: asset.timeSource,
    }),
  );
}

export function prepareWaterBodyWaves(snapshot: Pick<WaterBodySnapshot, 'asset' | 'dependencies'>) {
  const { waveSetGuid } = snapshot.asset;
  const dependency = waveSetGuid
    ? snapshot.dependencies.find(
        (entry) => entry.field === 'waveSetGuid' && entry.guid === waveSetGuid,
      )
    : undefined;
  const payload = dependency?.payload;
  const hasValidWaveSet =
    dependency?.status === 'valid' &&
    payload !== null &&
    typeof payload === 'object' &&
    'kind' in payload &&
    payload.kind === 'water-wave-set';
  return Object.freeze({
    dependency: dependency as WaterDependencySnapshot | undefined,
    cooked: hasValidWaveSet ? cookGerstnerWaveSet(payload as WaterWaveSetAsset) : undefined,
  });
}

export type WaterBodyWavePreparation = ReturnType<typeof prepareWaterBodyWaves>;

/** UE 5.8 UWaterBodyComponent::GetConstantSurfaceZ / GetConstantDepth / GetConstantVelocity. */
function buildFixedHeightSource(
  snapshot: WaterBodySnapshot,
  mode: WaterBodyHeightSourceMode,
): WaterBodyHeightSource {
  const { asset, worldMatrixM: m } = snapshot;
  const firstPt = resolveWaterSplinePoints(asset.spline)[0];
  const refPos: Vec3 =
    (asset.type === 'river' || asset.type === 'custom') && firstPt
      ? firstPt.positionM
      : [0, asset.baseHeightM, 0];
  const oceanOffset = asset.type === 'ocean' ? (asset.heightOffsetM ?? 0) : 0;
  const fixedHeightM = transformPoint(m, [refPos[0], refPos[1] + oceanOffset, refPos[2]])[1];

  let fixedVelocityXZ: Vec2 = [0, 0];
  if (firstPt) {
    const [tx, ty, tz] = firstPt.leaveTangentM;
    const dir = vecNormalize(
      [
        Number(m[0]) * tx + Number(m[4]) * ty + Number(m[8]) * tz,
        Number(m[1]) * tx + Number(m[5]) * ty + Number(m[9]) * tz,
        Number(m[2]) * tx + Number(m[6]) * ty + Number(m[10]) * tz,
      ],
      1e-6,
    );
    fixedVelocityXZ = [dir[0] * firstPt.velocityMPerSec, dir[2] * firstPt.velocityMPerSec];
  }
  const fixedDepthM =
    firstPt?.depthM || (asset.fixedWaterDepthM ?? WATER_BODY_DEFAULT_FIXED_WATER_DEPTH_M);
  return Object.freeze({
    ...mode,
    fixedHeightM,
    fixedDepthM,
    fixedVelocityXZ: Object.freeze(fixedVelocityXZ),
  });
}

function validDynamicBounds(bounds: WaterWaveUploadBody['dynamicBoundsCenterExtentXZ']): boolean {
  return (
    bounds === undefined ||
    (finiteVec(bounds, 4) &&
      bounds.every(gpuFinite) &&
      gpuPositive(bounds[2]) &&
      gpuPositive(bounds[3]))
  );
}

function resolveBodyWaveSet(snapshot: WaterBodySnapshot, preparation?: WaterBodyWavePreparation) {
  if (snapshot.asset.type === 'river' || !snapshot.asset.waveSetGuid) {
    return ok({
      waveSet: Object.freeze({
        inputDigest: EMPTY_DIGEST,
        waves: EMPTY_WAVES,
        depthMaskM: 0,
        maxWaveHeightM: snapshot.asset.maxWaveHeightM,
        timeSource: 'scene-clock' as const,
      }),
      supportsWaves: false,
      waveSetGuid: undefined as string | undefined,
    });
  }
  const resolvedPrep = preparation ?? prepareWaterBodyWaves(snapshot);
  if (resolvedPrep.dependency?.status !== 'valid' || !resolvedPrep.cooked) {
    return err<WaterError>({
      code: 'query-data-unavailable',
      expected: `admitted WaveSet dependency ${snapshot.asset.waveSetGuid}`,
      hint: 'refresh Body dependency closure',
      detail: {
        status: resolvedPrep.dependency?.status ?? 'missing',
        bodyGeneration: snapshot.sceneGeneration,
      },
    });
  }
  if (!resolvedPrep.cooked.ok) return resolvedPrep.cooked;
  const waveSet = resolvedPrep.cooked.value;
  if (
    snapshot.asset.maxWaveHeightM <
    waveSet.maxWaveHeightM + (snapshot.asset.maxWaveHeightOffsetM ?? 0)
  ) {
    return invalidWaveSource(
      'Body maxWaveHeightM covering WaveSet bound and component offset',
      'increase maxWaveHeightM',
    );
  }
  return ok({
    waveSet,
    supportsWaves: waveSet.waves.length > 0,
    waveSetGuid: snapshot.asset.waveSetGuid,
  });
}

export function buildWaterWaveUploadBody(
  snapshot: WaterBodySnapshot,
  context: WaterWaveUploadSnapshotContext,
  preparation?: WaterBodyWavePreparation,
): Result<WaterWaveUploadBody, WaterError> {
  if (!validDynamicBounds(context.dynamicBoundsCenterExtentXZ)) {
    return invalidWaveSource(
      'finite float32 Zone/view bounds with positive extents',
      'publish accepted Zone/view bounds',
    );
  }
  if (context.heightSource.kind === 'baked' && !context.bakedGrid) {
    return err({
      code: 'query-data-unavailable',
      expected: 'an accepted baked query grid',
      hint: 'publish baked grid first',
    });
  }
  const waveResolution = resolveBodyWaveSet(snapshot, preparation);
  if (!waveResolution.ok) return waveResolution;

  const localY = localSurfaceHeightM(snapshot.asset);
  const baseHeightM = (snapshot.worldMatrixM[5] ?? 0) * localY + (snapshot.worldMatrixM[13] ?? 0);
  const dynamicBounds = context.dynamicBoundsCenterExtentXZ;
  return ok(
    Object.freeze({
      worldId: context.worldId,
      worldIdentity: context.worldIdentity,
      bodyGuid: snapshot.guid,
      ...(waveResolution.value.waveSetGuid
        ? { waveSetGuid: waveResolution.value.waveSetGuid }
        : {}),
      bodyGeneration: snapshot.sceneGeneration,
      zoneGeneration: snapshot.binding.kind === 'bound' ? snapshot.binding.zoneGeneration : 0,
      waveSet: waveResolution.value.waveSet,
      timeSeconds: context.timeSeconds,
      previousTimeSeconds: context.previousTimeSeconds,
      baseHeightM,
      tileOriginWorldXZ: context.tileOriginWorldXZ ?? waterBodyWaveOriginXZ(snapshot),
      tileLengthM: WATER_WAVE_LWC_TILE_LENGTH_M,
      heightSource: buildFixedHeightSource(snapshot, context.heightSource),
      ...(dynamicBounds
        ? {
            dynamicBoundsCenterExtentXZ: Object.freeze([...dynamicBounds]) as typeof dynamicBounds,
          }
        : {}),
      ...(context.bakedGrid ? { bakedGrid: context.bakedGrid } : {}),
      supportsWaves: waveResolution.value.supportsWaves,
      usesFlatSurfaceHeight: snapshot.asset.type !== 'river',
      meshEdgeOverlayEnabled: Boolean(context.meshEdgeOverlayEnabled),
    }),
  );
}

/** UE 5.8 GerstnerWaveEvaluation::GetWaveAttenuationFactor. */
export function waterWaveDepthAttenuation(depthM: number, depthMaskM: number): number {
  return depthMaskM > 0 ? 1 - Math.exp(-Math.max(depthM, 0) / (depthMaskM / 2)) : 1;
}

interface WavePhaseSample {
  phase: number;
  sine: number;
  cosine: number;
}

/** UE 5.8 BlendWaveBetweenLWCTiles over 20,971.52 m LWC tiles with 4 m border blend. */
function sampleLwcWavePhase(
  worldX: number,
  worldZ: number,
  timeSeconds: number,
  wave: CookedGerstnerWave,
  sampleOut?: WavePhaseSample,
): number {
  const tileLength = WATER_WAVE_LWC_TILE_LENGTH_M;
  const tileOffsetX = worldX - Math.floor(worldX / tileLength + 0.5) * tileLength;
  const tileOffsetZ = worldZ - Math.floor(worldZ / tileLength + 0.5) * tileLength;
  const waveTime = wave.omegaPerSec * timeSeconds;
  const phase =
    (tileOffsetX * wave.directionXZ[0] + tileOffsetZ * wave.directionXZ[1]) * wave.kPerM - waveTime;
  if (sampleOut) {
    sampleOut.phase = phase;
    sampleOut.sine = Math.sin(phase);
  }
  let cosine = Math.cos(phase);
  const borderX = tileLength * 0.5 - Math.abs(tileOffsetX);
  const borderZ = tileLength * 0.5 - Math.abs(tileOffsetZ);
  const blendWidth = WATER_WAVE_EDGE_BLEND_WIDTH_M;
  if (borderX < blendWidth || borderZ < blendWidth) {
    const alpha =
      Math.max(0, Math.min(1, borderX / blendWidth)) *
      Math.max(0, Math.min(1, borderZ / blendWidth));
    const borderPhase =
      (borderX * wave.directionXZ[0] + borderZ * wave.directionXZ[1]) * wave.kPerM - waveTime;
    if (sampleOut) {
      const borderSin = Math.sin(borderPhase);
      sampleOut.sine = borderSin + (sampleOut.sine - borderSin) * alpha;
    }
    const borderCos = Math.cos(borderPhase);
    cosine = borderCos + (cosine - borderCos) * alpha;
  }
  if (sampleOut) sampleOut.cosine = cosine;
  return cosine;
}

export function evaluateGerstnerWavesGpuForward(
  input: GerstnerEvaluationInput,
): GerstnerEvaluation {
  const attenuation = waterWaveDepthAttenuation(input.depthM, input.depthMaskM);
  const trig: WavePhaseSample = { phase: 0, sine: 0, cosine: 0 };
  let dispX = 0;
  let dispY = 0;
  let dispZ = 0;
  let velX = 0;
  let velY = 0;
  let velZ = 0;
  let normX = 0;
  let normY = 0;
  let normZ = 0;
  for (const wave of input.waves) {
    sampleLwcWavePhase(input.positionXZ[0], input.positionXZ[1], input.timeSeconds, wave, trig);
    const amplitude = wave.amplitudeM * attenuation;
    const horizontalShift = -wave.gpuQ * amplitude * trig.sine;
    const horizontalSpeed = wave.gpuQ * amplitude * wave.omegaPerSec * trig.cosine;
    const [dirX, dirZ] = wave.directionXZ;
    const slopeAmplitude = amplitude * wave.kPerM;
    dispX += horizontalShift * dirX;
    dispY += amplitude * trig.cosine;
    dispZ += horizontalShift * dirZ;
    velX += horizontalSpeed * dirX;
    velY += amplitude * wave.omegaPerSec * trig.sine;
    velZ += horizontalSpeed * dirZ;
    normX += trig.sine * slopeAmplitude * dirX;
    normY +=
      trig.cosine * wave.steepness * Math.max(0, Math.min(1, (amplitude * 50) / wave.wavelengthM));
    normZ += trig.sine * slopeAmplitude * dirZ;
  }
  const normalLen = Math.hypot(normX, 1 - normY, normZ) || 1;
  return Object.freeze({
    displacementM: [dispX, dispY, dispZ] as const,
    normalYUp: [normX / normalLen, (1 - normY) / normalLen, normZ / normalLen] as const,
    velocityMPerSec: [velX, velY, velZ] as const,
  });
}

/** UE 5.8 GerstnerWaveEvaluation::GetSimpleWaveHeightAtPosition. */
export function evaluateGerstnerWavesCpuSimple(input: GerstnerEvaluationInput): number {
  const attenuation = waterWaveDepthAttenuation(input.depthM, input.depthMaskM);
  let height = 0;
  for (const wave of input.waves) {
    height +=
      wave.amplitudeM *
      attenuation *
      sampleLwcWavePhase(input.positionXZ[0], input.positionXZ[1], input.timeSeconds, wave);
  }
  return height;
}

/** UE 5.8 GerstnerWaveEvaluation::GetWaveHeightAtPosition two-sample steepness inversion. */
export function evaluateGerstnerWavesCpuFull(input: GerstnerEvaluationInput): GerstnerEvaluation {
  const attenuation = waterWaveDepthAttenuation(input.depthM, input.depthMaskM);
  const center: WavePhaseSample = { phase: 0, sine: 0, cosine: 0 };
  const probe: WavePhaseSample = { phase: 0, sine: 0, cosine: 0 };
  const twoPi = Math.PI * 2;
  let surfaceHeight = 0;
  let normalX = 0;
  let normalZ = 0;
  let velocityX = 0;
  let velocityY = 0;
  let velocityZ = 0;

  for (const wave of input.waves) {
    sampleLwcWavePhase(input.positionXZ[0], input.positionXZ[1], input.timeSeconds, wave, center);
    let sine = center.sine;
    let cosine = center.cosine;
    const [dirX, dirZ] = wave.directionXZ;

    if (wave.cpuQM !== 0) {
      const wrappedPhase =
        center.phase >= 0 ? center.phase % twoPi : twoPi - Math.abs(center.phase % twoPi);
      const firstHalf = wrappedPhase < Math.PI;
      const probeStep = firstHalf ? wave.cpuQM : -wave.cpuQM;
      sampleLwcWavePhase(
        input.positionXZ[0] + probeStep * dirX,
        input.positionXZ[1] + probeStep * dirZ,
        input.timeSeconds,
        wave,
        probe,
      );
      const centerShift = -wave.cpuQM * center.sine;
      const probeShift = -wave.cpuQM * probe.sine + probeStep;
      const span = firstHalf ? probeShift - centerShift : centerShift - probeShift;
      const blend = -(firstHalf ? centerShift : probeShift) / (span > 0 ? span : 1);
      const left = firstHalf ? center : probe;
      const right = firstHalf ? probe : center;
      sine = left.sine + (right.sine - left.sine) * blend;
      cosine = left.cosine + (right.cosine - left.cosine) * blend;
    }

    const amplitude = wave.amplitudeM * attenuation;
    const slope = sine * wave.amplitudeM * wave.kPerM;
    const horizontalSpeed = wave.cpuQM * attenuation * wave.omegaPerSec * cosine;
    surfaceHeight += amplitude * cosine;
    normalX += slope * dirX;
    normalZ += slope * dirZ;
    velocityX += horizontalSpeed * dirX;
    velocityY += amplitude * wave.omegaPerSec * sine;
    velocityZ += horizontalSpeed * dirZ;
  }

  const normalLen = Math.hypot(normalX, 1, normalZ);
  return Object.freeze({
    displacementM: [0, surfaceHeight, 0] as const,
    normalYUp: [normalX / normalLen, 1 / normalLen, normalZ / normalLen] as const,
    velocityMPerSec: [velocityX, velocityY, velocityZ] as const,
  });
}

function validBakedGrid(grid: WaterBakedQueryGrid | undefined): grid is WaterBakedQueryGrid {
  if (
    !grid ||
    !Number.isSafeInteger(grid.width) ||
    !Number.isSafeInteger(grid.height) ||
    grid.width < 3 ||
    grid.height < 3 ||
    grid.width * grid.height * 4 !== grid.samples.length ||
    grid.spacingXZ[0] <= 0 ||
    grid.spacingXZ[1] <= 0 ||
    !gpuFinite(grid.originXZ[0]) ||
    !gpuFinite(grid.originXZ[1]) ||
    !gpuFinite(grid.originY) ||
    !gpuFinite(grid.spacingXZ[0]) ||
    !gpuFinite(grid.spacingXZ[1])
  ) {
    return false;
  }
  for (let i = 0; i < grid.samples.length; i++) {
    if (!gpuFinite(grid.samples[i])) return false;
  }
  return true;
}

function validHeightSource(source: WaterBodyHeightSource | undefined): boolean {
  if (
    !source ||
    !finiteVec(source.fixedVelocityXZ, 2) ||
    !finite(source.fixedHeightM) ||
    !nonnegative(source.fixedDepthM)
  ) {
    return false;
  }
  return (
    source.kind === 'fixed' ||
    ((source.kind === 'water-info' || source.kind === 'baked') &&
      u32(source.zoneIndex) &&
      u32(source.slice))
  );
}

function validUploadWaveSet(waveSet: CookedGerstnerWaveSet): boolean {
  return (
    nonnegative(waveSet.depthMaskM) &&
    nonnegative(waveSet.maxWaveHeightM) &&
    Boolean(waveSet.inputDigest) &&
    waveSet.waves.every(validCookedWave)
  );
}

function validUploadBody(body: WaterWaveUploadBody): boolean {
  return (
    Number.isSafeInteger(body.worldId) &&
    body.worldId >= 0 &&
    Boolean(body.worldIdentity && body.bodyGuid) &&
    u32(body.bodyGeneration) &&
    u32(body.zoneGeneration) &&
    (!body.supportsWaves || Boolean(body.waveSetGuid)) &&
    body.tileLengthM === WATER_WAVE_LWC_TILE_LENGTH_M &&
    validUploadWaveSet(body.waveSet) &&
    gpuFinite(body.timeSeconds) &&
    gpuFinite(body.previousTimeSeconds) &&
    gpuFinite(body.baseHeightM) &&
    gpuFinite(body.tileOriginWorldXZ[0]) &&
    gpuFinite(body.tileOriginWorldXZ[1]) &&
    validHeightSource(body.heightSource) &&
    validDynamicBounds(body.dynamicBoundsCenterExtentXZ)
  );
}

function collectSharedWaveSets(
  orderedBodies: readonly WaterWaveUploadBody[],
  ownerKeyOf: (body: WaterWaveUploadBody) => string,
) {
  const seenOwners = new Set<string>();
  const sharedSets = new Map<string, { waveSet: CookedGerstnerWaveSet; firstWave: number }>();
  for (const body of orderedBodies) {
    const ownerKey = ownerKeyOf(body);
    if (seenOwners.has(ownerKey)) {
      return invalidWaveSource(
        'unique World/body owner keys in a wave upload view',
        'deduplicate scene body identities',
      );
    }
    seenOwners.add(ownerKey);
    if (!body.supportsWaves) continue;
    const waveSetKey = `${body.waveSetGuid}:${body.waveSet.inputDigest}`;
    const existing = sharedSets.get(waveSetKey);
    if (
      existing &&
      (existing.waveSet.waves.length !== body.waveSet.waves.length ||
        existing.waveSet.maxWaveHeightM !== body.waveSet.maxWaveHeightM)
    ) {
      return invalidWaveSource(
        'one immutable cooked WaveSet closure per WaveSet GUID and digest',
        'reconcile shared WaveSet references',
      );
    }
    if (!existing) sharedSets.set(waveSetKey, { waveSet: body.waveSet, firstWave: 0 });
  }
  const packedWaves: CookedGerstnerWave[] = [];
  for (const [waveSetKey, entry] of [...sharedSets].sort(([a], [b]) => a.localeCompare(b))) {
    if (entry.waveSet.waves.length > WATER_WAVE_UPLOAD_CAPACITY) {
      return err<WaterError>({
        code: 'wave-upload-capacity-exceeded',
        expected: `<= ${WATER_WAVE_UPLOAD_CAPACITY} waves`,
        hint: 'reduce WaveSet wave count',
        detail: { waveSetKey },
      });
    }
    entry.firstWave = packedWaves.length;
    packedWaves.push(...entry.waveSet.waves);
  }
  return ok({ sharedSets, packedWaves });
}

function writeF32(view: DataView, byteOffset: number, ...values: readonly number[]): void {
  for (let i = 0; i < values.length; i++) {
    view.setFloat32(byteOffset + i * 4, values[i] ?? 0, true);
  }
}

function writeU32(view: DataView, byteOffset: number, ...values: readonly number[]): void {
  for (let i = 0; i < values.length; i++) {
    view.setUint32(byteOffset + i * 4, values[i] ?? 0, true);
  }
}

function packBodyDataBuffer(rows: readonly WaterBodyData[]): Uint8Array {
  const buffer = new Uint8Array(rows.length * WATER_BODY_DATA_STRIDE_BYTES);
  const view = new DataView(buffer.buffer);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] as WaterBodyData;
    const base = i * WATER_BODY_DATA_STRIDE_BYTES;
    const hs = row.heightSource;
    writeU32(view, base, row.firstWave, row.waveCount, row.bodyGeneration, row.flags);
    writeF32(
      view,
      base + 16,
      row.timeSeconds,
      row.previousTimeSeconds,
      row.depthMaskM,
      row.maxWaveHeightM,
    );
    writeF32(view, base + 32, row.tileOriginHighXZ[0], row.tileOriginHighXZ[1]);
    writeF32(view, base + 48, row.tileOriginLowXZ[0], row.tileOriginLowXZ[1]);
    writeF32(view, base + 64, row.tileLengthM, row.edgeBlendWidthM, row.baseHeightM);
    writeF32(
      view,
      base + 80,
      hs.fixedHeightM,
      hs.fixedDepthM,
      hs.fixedVelocityXZ[0],
      hs.fixedVelocityXZ[1],
    );
    writeU32(
      view,
      base + 96,
      (row.flags & 1) | (HEIGHT_KIND_CODE[hs.kind] << 1),
      hs.kind === 'fixed' ? 0 : hs.zoneIndex,
      hs.kind === 'fixed' ? 0 : hs.slice,
    );
    if (row.dynamicBoundsCenterExtentXZ) {
      writeF32(view, base + 112, ...row.dynamicBoundsCenterExtentXZ);
    }
  }
  return buffer;
}

function packWaveDataBuffer(packedWaves: readonly CookedGerstnerWave[]): Uint8Array {
  const waveBuffer = new Uint8Array(packedWaves.length * WATER_GERSTNER_WAVE_STRIDE_BYTES);
  const view = new DataView(waveBuffer.buffer);
  for (let i = 0; i < packedWaves.length; i++) {
    const w = packedWaves[i] as CookedGerstnerWave;
    writeF32(
      view,
      i * WATER_GERSTNER_WAVE_STRIDE_BYTES,
      w.directionXZ[0],
      w.directionXZ[1],
      w.amplitudeM,
      w.wavelengthM,
      w.steepness,
      w.kPerM,
      w.omegaPerSec,
      w.gpuQ,
      w.cpuQM,
      w.maxHeightM,
    );
  }
  return waveBuffer;
}

function packBakedQueryGrids(orderedBodies: readonly WaterWaveUploadBody[]) {
  const descriptorBuffer = new Uint8Array(
    Math.max(1, orderedBodies.length) * WATER_BAKED_DESCRIPTOR_STRIDE_BYTES,
  );
  const view = new DataView(descriptorBuffer.buffer);
  let totalSampleFloats = 0;
  for (const body of orderedBodies) {
    if (!body.bakedGrid && body.heightSource.kind !== 'baked') continue;
    if (!validBakedGrid(body.bakedGrid)) {
      return invalidWaveSource('a finite, dimensionally valid Baked grid', 'publish a valid grid');
    }
    totalSampleFloats += body.bakedGrid.samples.length;
  }
  const contiguousSamples = new Float32Array(totalSampleFloats);
  const bakedSources: WaterBakedUploadSource[] = [];
  let floatCursor = 0;
  for (let bodyIndex = 0; bodyIndex < orderedBodies.length; bodyIndex++) {
    const body = orderedBodies[bodyIndex] as WaterWaveUploadBody;
    const grid = body.bakedGrid;
    if (!grid) continue;
    const cellCount = grid.width * grid.height;
    const cellOffset = floatCursor >>> 2;
    const base = bodyIndex * WATER_BAKED_DESCRIPTOR_STRIDE_BYTES;
    writeF32(
      view,
      base,
      grid.originXZ[0],
      grid.originXZ[1],
      grid.spacingXZ[0],
      grid.spacingXZ[1],
      grid.originY,
    );
    writeU32(view, base + 32, grid.width, grid.height, cellOffset, 1);
    contiguousSamples.set(grid.samples, floatCursor);
    floatCursor += grid.samples.length;
    bakedSources.push(
      Object.freeze({
        bodyIndex,
        worldIdentity: body.worldIdentity,
        bodyGuid: body.bodyGuid,
        bodyGeneration: body.bodyGeneration,
        zoneGeneration: body.zoneGeneration,
        descriptorRange: [base, base + WATER_BAKED_DESCRIPTOR_STRIDE_BYTES] as const,
        sampleRange: [cellOffset * 16, (cellOffset + cellCount) * 16] as const,
      }),
    );
  }
  return ok({
    descriptorBuffer,
    samplesBuffer: new Uint8Array(contiguousSamples.buffer),
    bakedSources: Object.freeze(bakedSources),
  });
}

export function buildWaterWaveUploadPlan(bodies: readonly WaterWaveUploadBody[]) {
  if (!bodies.every(validUploadBody)) {
    return invalidWaveSource(
      'valid per-view body snapshots, finite LWC inputs and height sources',
      'reconcile body ownership',
    );
  }
  const ownerKeyOf = (body: WaterWaveUploadBody): string =>
    waterBodyOwnerKey(body.worldIdentity, body.bodyGuid, body.bodyGeneration, body.zoneGeneration);
  const orderedBodies = [...bodies].sort((a, b) => ownerKeyOf(a).localeCompare(ownerKeyOf(b)));
  const collected = collectSharedWaveSets(orderedBodies, ownerKeyOf);
  if (!collected.ok) return collected;
  const packedBaked = packBakedQueryGrids(orderedBodies);
  if (!packedBaked.ok) return packedBaked;

  const { sharedSets, packedWaves } = collected.value;
  const bodyData: WaterBodyData[] = [];
  const bodyIndices = new Map<string, number>();
  const bodyZoneGenerations = new Map<string, number>();

  for (const body of orderedBodies) {
    const sharedEntry = body.supportsWaves
      ? sharedSets.get(`${body.waveSetGuid}:${body.waveSet.inputDigest}`)
      : undefined;
    const highX = Math.floor(body.tileOriginWorldXZ[0] / body.tileLengthM + 0.5) * body.tileLengthM;
    const highZ = Math.floor(body.tileOriginWorldXZ[1] / body.tileLengthM + 0.5) * body.tileLengthM;
    const lowX = body.tileOriginWorldXZ[0] - highX;
    const lowZ = body.tileOriginWorldXZ[1] - highZ;
    if (!gpuFinite(highX) || !gpuFinite(highZ) || !gpuFinite(lowX) || !gpuFinite(lowZ)) {
      return invalidWaveSource('float32 LWC tile origin parts', 'rebase view origin');
    }
    const ownerKey = ownerKeyOf(body);
    bodyIndices.set(ownerKey, bodyData.length);
    bodyZoneGenerations.set(ownerKey, body.zoneGeneration);
    const flags =
      Number(body.supportsWaves) |
      (Number(body.usesFlatSurfaceHeight) << 1) |
      (Number(body.meshEdgeOverlayEnabled) << 2);
    const dynamicBounds = body.dynamicBoundsCenterExtentXZ;
    bodyData.push(
      Object.freeze({
        firstWave: sharedEntry ? sharedEntry.firstWave : packedWaves.length,
        waveCount: sharedEntry ? sharedEntry.waveSet.waves.length : 0,
        bodyGeneration: body.bodyGeneration,
        flags,
        timeSeconds: body.timeSeconds,
        previousTimeSeconds: body.previousTimeSeconds,
        depthMaskM: body.waveSet.depthMaskM,
        maxWaveHeightM: body.waveSet.maxWaveHeightM,
        tileOriginHighXZ: [highX, highZ] as const,
        tileOriginLowXZ: [lowX, lowZ] as const,
        tileLengthM: body.tileLengthM,
        edgeBlendWidthM: WATER_WAVE_EDGE_BLEND_WIDTH_M,
        baseHeightM: body.baseHeightM,
        heightSource: body.heightSource,
        ...(dynamicBounds
          ? {
              dynamicBoundsCenterExtentXZ: Object.freeze([
                ...dynamicBounds,
              ]) as typeof dynamicBounds,
            }
          : {}),
      }),
    );
  }

  return ok(
    Object.freeze({
      bodyData: Object.freeze(bodyData) as readonly WaterBodyData[],
      waves: Object.freeze(packedWaves) as readonly CookedGerstnerWave[],
      bodyBuffer: packBodyDataBuffer(bodyData),
      waveBuffer: packWaveDataBuffer(packedWaves),
      bodyIndices: bodyIndices as ReadonlyMap<string, number>,
      bodyZoneGenerations: bodyZoneGenerations as ReadonlyMap<string, number>,
      bakedDescriptorBuffer: packedBaked.value.descriptorBuffer,
      bakedSamplesBuffer: packedBaked.value.samplesBuffer,
      bakedSources: packedBaked.value.bakedSources,
    }),
  );
}

export type WaterWaveUploadPlan = Extract<
  ReturnType<typeof buildWaterWaveUploadPlan>,
  { ok: true }
>['value'];
