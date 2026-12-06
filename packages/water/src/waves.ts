import {
  canonicalJson,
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
  WaterBakedQueryLineage,
  WaterBodySnapshot,
  WaterDependencySnapshot,
  WaterError,
  WaterWaveSetAsset,
  WaterWaveSource,
} from './contracts.js';
import { snapshotWaterBakedQueryGrid } from './contracts.js';
import { transformPoint } from './mesh-transforms.js';
import { requireWaterValue } from './required-value.js';
import {
  asRecord,
  finite,
  finiteVec,
  gpuFinite,
  gpuPositive,
  nonnegative,
  positive,
  sha256Hex,
  u32,
} from './validation-schema.js';

export const WATER_WAVE_GRAVITY_M_PER_SEC2 = 9.8;
export const WATER_WAVE_EDGE_BLEND_WIDTH_M = 4;
export const WATER_WAVE_LWC_TILE_LENGTH_M = 20971.52;
export const WATER_WAVE_UPLOAD_CAPACITY = 4096;
export const WATER_BODY_DATA_STRIDE_BYTES = 128;
export const WATER_GERSTNER_WAVE_STRIDE_BYTES = 48;
export const WATER_BAKED_DESCRIPTOR_STRIDE_BYTES = 48;
const WATER_BAKED_DESCRIPTOR_VALID_OFFSET_BYTES = 44;

export function isWaterBakedSourceAvailable(descriptors: Uint8Array, bodyIndex: number): boolean {
  const offset = bodyIndex * WATER_BAKED_DESCRIPTOR_STRIDE_BYTES;
  return (
    Number.isSafeInteger(bodyIndex) &&
    bodyIndex >= 0 &&
    offset + WATER_BAKED_DESCRIPTOR_STRIDE_BYTES <= descriptors.byteLength &&
    new DataView(descriptors.buffer, descriptors.byteOffset, descriptors.byteLength).getUint32(
      offset + WATER_BAKED_DESCRIPTOR_VALID_OFFSET_BYTES,
      true,
    ) === 1
  );
}

export type WaterBodyHeightSourceMode =
  | Readonly<{ kind: 'fixed' }>
  | Readonly<{ kind: 'water-info'; zoneIndex: number; slice: number }>
  | Readonly<{ kind: 'baked'; zoneIndex: number; slice: number }>;

export type WaterBodyHeightSource = WaterBodyHeightSourceMode &
  Readonly<{ fixedHeightM: number; fixedDepthM: number; fixedVelocityXZ: Vec2 }>;

export function waterBodyOwnerKey(
  worldIdentity: string,
  bodyGuid: string,
  bodyGeneration: number,
  zoneGeneration: number,
): string {
  if (
    typeof worldIdentity !== 'string' ||
    !worldIdentity ||
    !bodyGuid ||
    !u32(bodyGeneration) ||
    !u32(zoneGeneration)
  )
    throw new RangeError(
      'Water body owner keys require stable World identity and unsigned body/Zone generations',
    );
  return JSON.stringify([worldIdentity, bodyGuid, bodyGeneration, zoneGeneration]);
}

export type CookedGerstnerWave = Readonly<{
  directionXZ: Vec2;
  amplitudeM: number;
  wavelengthM: number;
  steepness: number;
  kPerM: number;
  omegaPerSec: number;
  gpuQ: number;
  cpuQM: number;
  maxHeightM: number;
}>;
export type CookedGerstnerWaveSet = Readonly<{
  inputDigest: string;
  waves: readonly CookedGerstnerWave[];
  depthMaskM: number;
  maxWaveHeightM: number;
  timeSource: WaterWaveSetAsset['timeSource'];
}>;
export type WaterBodyData = Readonly<{
  firstWave: number;
  waveCount: number;
  bodyGeneration: number;
  flags: number;
  timeSeconds: number;
  previousTimeSeconds: number;
  depthMaskM: number;
  maxWaveHeightM: number;
  tileOriginHighXZ: Vec2;
  tileOriginLowXZ: Vec2;
  tileLengthM: number;
  edgeBlendWidthM: number;
  baseHeightM: number;
  heightSource: WaterBodyHeightSource;
  dynamicBoundsCenterExtentXZ?: readonly [number, number, number, number];
}>;

export function waterBodyWaveOriginXZ(
  snapshot: Pick<WaterBodySnapshot, 'asset' | 'worldMatrixM'>,
): Vec2 {
  const localY =
    snapshot.asset.baseHeightM +
    (snapshot.asset.type === 'ocean' ? (snapshot.asset.heightOffsetM ?? 0) : 0);
  return [
    requireWaterValue(snapshot.worldMatrixM[4]) * localY +
      requireWaterValue(snapshot.worldMatrixM[12]),
    requireWaterValue(snapshot.worldMatrixM[6]) * localY +
      requireWaterValue(snapshot.worldMatrixM[14]),
  ];
}

export type WaterWaveUploadBody = Readonly<{
  worldId: number;
  worldIdentity: string;
  bodyGuid: string;
  waveSetGuid?: string;
  bodyGeneration: number;
  zoneGeneration: number;
  waveSet: CookedGerstnerWaveSet;
  timeSeconds: number;
  previousTimeSeconds: number;
  baseHeightM: number;
  tileOriginWorldXZ: Vec2;
  tileLengthM: number;
  heightSource: WaterBodyHeightSource;
  dynamicBoundsCenterExtentXZ?: readonly [number, number, number, number];
  supportsWaves: boolean;
  usesFlatSurfaceHeight: boolean;
  meshEdgeOverlayEnabled: boolean;
  bakedGrid?: WaterBakedQueryGrid;
}>;
export type WaterWaveUploadPlan = Readonly<{
  bodyData: readonly WaterBodyData[];
  waves: readonly CookedGerstnerWave[];
  bodyBuffer: Uint8Array;
  waveBuffer: Uint8Array;
  bodyIndices: ReadonlyMap<string, number>;
  bodyZoneGenerations: ReadonlyMap<string, number>;
  bakedDescriptorBuffer: Uint8Array;
  bakedSamplesBuffer: Uint8Array;
  bakedSources: readonly WaterBakedUploadSource[];
}>;
export type WaterBakedUploadSource = Readonly<{
  readonly bodyIndex: number;
  readonly worldIdentity: string;
  readonly bodyGuid: string;
  readonly bodyGeneration: number;
  readonly zoneGeneration: number;
  readonly descriptorRange: readonly [number, number];
  readonly sampleRange: readonly [number, number];
  readonly lineage?: WaterBakedQueryLineage;
}>;
export type WaterWaveUploadSnapshotContext = Readonly<{
  worldId: number;
  worldIdentity: string;
  timeSeconds: number;
  previousTimeSeconds: number;
  heightSource: WaterBodyHeightSourceMode;
  dynamicBoundsCenterExtentXZ?: readonly [number, number, number, number];
  meshEdgeOverlayEnabled?: boolean;
  bakedGrid?: WaterBakedQueryGrid;
  tileOriginWorldXZ?: Vec2;
}>;

const invalid = (expected: string, hint: string, detail?: unknown): Result<never, WaterError> =>
  err({ code: 'invalid-source', expected, hint, ...(detail === undefined ? {} : { detail }) });

const validDynamicBounds = (v: WaterWaveUploadBody['dynamicBoundsCenterExtentXZ']): boolean =>
  v === undefined ||
  (finiteVec(v, 4) && v.every(gpuFinite) && gpuPositive(v[2]) && gpuPositive(v[3]));

const validHeightSource = (s: WaterBodyHeightSource): boolean =>
  finiteVec(s.fixedVelocityXZ, 2) &&
  finite(s.fixedHeightM) &&
  nonnegative(s.fixedDepthM) &&
  (s.kind === 'fixed' ||
    ((s.kind === 'water-info' || s.kind === 'baked') && u32(s.zoneIndex) && u32(s.slice)));

function fixedBodyHeightSource(
  snapshot: WaterBodySnapshot,
  mode: WaterBodyHeightSourceMode,
): WaterBodyHeightSource {
  const { asset, worldMatrixM: m } = snapshot;
  const first = resolveWaterSplinePoints(asset.spline)[0];
  const nonflat = asset.type === 'river' || asset.type === 'custom';
  const pos: Vec3 = nonflat && first ? first.positionM : [0, asset.baseHeightM, 0];
  const heightOffsetM = asset.type === 'ocean' ? (asset.heightOffsetM ?? 0) : 0;
  const fixedHeightM = transformPoint(m, [pos[0], pos[1] + heightOffsetM, pos[2]])[1];
  let fixedVelocityXZ: Vec2 = [0, 0];
  if (first) {
    const t = first.leaveTangentM;
    const x =
      requireWaterValue(m[0]) * t[0] +
      requireWaterValue(m[4]) * t[1] +
      requireWaterValue(m[8]) * t[2];
    const y =
      requireWaterValue(m[1]) * t[0] +
      requireWaterValue(m[5]) * t[1] +
      requireWaterValue(m[9]) * t[2];
    const z =
      requireWaterValue(m[2]) * t[0] +
      requireWaterValue(m[6]) * t[1] +
      requireWaterValue(m[10]) * t[2];
    const length = Math.hypot(x, y, z);
    if (length > 1e-6)
      fixedVelocityXZ = [
        (x / length) * first.velocityMPerSec,
        (z / length) * first.velocityMPerSec,
      ];
  }
  return Object.freeze({
    ...mode,
    fixedHeightM,
    fixedDepthM:
      first?.depthM || (asset.fixedWaterDepthM ?? WATER_BODY_DEFAULT_FIXED_WATER_DEPTH_M),
    fixedVelocityXZ: Object.freeze(fixedVelocityXZ),
  });
}

export function validWaterWaveSource(value: unknown): value is WaterWaveSource {
  const wave = asRecord(value);
  return (
    wave !== undefined &&
    finiteVec(wave.directionXZ, 2) &&
    Math.hypot(...wave.directionXZ) > 0 &&
    positive(wave.wavelengthM) &&
    nonnegative(wave.amplitudeM) &&
    finite(wave.steepness)
  );
}

export function waterWaveAmplitudeBound(waves: readonly WaterWaveSource[]): number {
  return waves.reduce((sum, wave) => sum + wave.amplitudeM, 0);
}

const validCookedWave = (w: CookedGerstnerWave): boolean =>
  [
    ...w.directionXZ,
    w.amplitudeM,
    w.wavelengthM,
    w.steepness,
    w.kPerM,
    w.omegaPerSec,
    w.gpuQ,
    w.cpuQM,
    w.maxHeightM,
  ].every(Number.isFinite) &&
  Math.hypot(...w.directionXZ) > 0 &&
  w.amplitudeM >= 0 &&
  w.wavelengthM > 0 &&
  w.maxHeightM >= 0;

export function cookGerstnerWaveSet(
  asset: WaterWaveSetAsset,
): Result<CookedGerstnerWaveSet, WaterError> {
  if (
    asset.kind !== 'water-wave-set' ||
    !Array.isArray(asset.waves) ||
    asset.waves.length === 0 ||
    !nonnegative(asset.depthMaskM) ||
    !nonnegative(asset.maxWaveHeightM) ||
    !sha256Hex(asset.inputDigest)
  )
    return invalid(
      'a non-empty admitted WaterWaveSet asset',
      'cook and validate the WaveSet before compiling its GPU ABI',
    );
  const waves: CookedGerstnerWave[] = [];
  for (const wave of asset.waves) {
    const cooked = cookWave(wave);
    if (!cooked)
      return invalid(
        'finite waves with positive wavelength and non-zero direction',
        'repair the WaveSet asset before compiling the GPU ABI',
      );
    waves.push(cooked);
  }
  const amplitudeBound = waterWaveAmplitudeBound(waves);
  if (asset.maxWaveHeightM < amplitudeBound)
    return invalid(
      'maxWaveHeightM at least the sum of wave amplitudes',
      'increase the authored conservative bound before publishing the WaveSet',
      { amplitudeBoundM: amplitudeBound, authoredMaxWaveHeightM: asset.maxWaveHeightM },
    );
  return ok(
    Object.freeze({
      inputDigest: asset.inputDigest,
      waves: Object.freeze(waves),
      depthMaskM: asset.depthMaskM,
      maxWaveHeightM: asset.maxWaveHeightM,
      timeSource: asset.timeSource,
    }),
  );
}

export type WaterBodyWavePreparation = Readonly<{
  dependency: WaterDependencySnapshot | undefined;
  cooked: Result<CookedGerstnerWaveSet, WaterError> | undefined;
}>;

export function prepareWaterBodyWaves(
  snapshot: Pick<WaterBodySnapshot, 'asset' | 'dependencies'>,
): WaterBodyWavePreparation {
  const dependency = snapshot.asset.waveSetGuid
    ? snapshot.dependencies.find(
        (entry) => entry.field === 'waveSetGuid' && entry.guid === snapshot.asset.waveSetGuid,
      )
    : undefined;
  const payload = dependency?.payload;
  return Object.freeze({
    dependency,
    cooked:
      dependency?.status === 'valid' &&
      payload !== null &&
      typeof payload === 'object' &&
      'kind' in payload &&
      payload.kind === 'water-wave-set'
        ? cookGerstnerWaveSet(payload as WaterWaveSetAsset)
        : undefined,
  });
}

export function buildWaterWaveUploadBody(
  snapshot: WaterBodySnapshot,
  context: WaterWaveUploadSnapshotContext,
): Result<WaterWaveUploadBody, WaterError> {
  return buildPreparedWaterWaveUploadBody(snapshot, context);
}

function resolveBodyWaveClosure(
  snapshot: WaterBodySnapshot,
  preparation?: WaterBodyWavePreparation,
): Result<{ waveSet: CookedGerstnerWaveSet; supportsWaves: boolean }, WaterError> {
  if (snapshot.asset.type === 'river' || !snapshot.asset.waveSetGuid)
    return ok({
      waveSet: Object.freeze({
        inputDigest: '0'.repeat(64),
        waves: Object.freeze([]),
        depthMaskM: 0,
        maxWaveHeightM: snapshot.asset.maxWaveHeightM,
        timeSource: 'scene-clock' as const,
      }),
      supportsWaves: false,
    });
  const prepared = preparation ?? prepareWaterBodyWaves(snapshot);
  const dependency = prepared.dependency;
  if (
    dependency?.status !== 'valid' ||
    !dependency.payload ||
    (dependency.payload as { kind?: string }).kind !== 'water-wave-set'
  )
    return err({
      code: 'query-data-unavailable',
      expected: `admitted WaveSet dependency ${snapshot.asset.waveSetGuid} in Body generation ${snapshot.sceneGeneration}`,
      hint: 'refresh the accepted Body dependency closure before preparing this view upload',
      detail: {
        status: dependency?.status ?? 'missing',
        bodyGeneration: snapshot.sceneGeneration,
      },
    });
  if (prepared.cooked === undefined)
    return invalid('an admitted WaveSet payload', 'refresh the accepted Body dependency closure');
  if (!prepared.cooked.ok) return prepared.cooked;
  const waveSet = prepared.cooked.value;
  if (
    snapshot.asset.maxWaveHeightM <
    waveSet.maxWaveHeightM + (snapshot.asset.maxWaveHeightOffsetM ?? 0)
  )
    return invalid(
      'Body maxWaveHeightM covering the WaveSet bound and authored component-bound offset',
      'increase the one total Body wave envelope; do not add the offset again in consumers',
    );
  return ok({ waveSet, supportsWaves: waveSet.waves.length > 0 });
}

export function buildPreparedWaterWaveUploadBody(
  snapshot: WaterBodySnapshot,
  context: WaterWaveUploadSnapshotContext,
  preparation?: WaterBodyWavePreparation,
): Result<WaterWaveUploadBody, WaterError> {
  if (!validDynamicBounds(context.dynamicBoundsCenterExtentXZ))
    return invalid(
      'finite float32 Zone/view bounds with positive extents',
      'publish the exact accepted Zone/view bounds or omit bounds for an unbound Body',
    );
  const waveClosure = resolveBodyWaveClosure(snapshot, preparation);
  if (!waveClosure.ok) return waveClosure;
  if (context.heightSource.kind === 'baked' && context.bakedGrid === undefined)
    return err({
      code: 'query-data-unavailable',
      expected: 'an accepted baked query grid for this body generation',
      hint: 'publish the baked grid before selecting the Baked GPU source',
      detail: { bodyGuid: snapshot.guid, bodyGeneration: snapshot.sceneGeneration },
    });
  const localY =
    snapshot.asset.baseHeightM +
    (snapshot.asset.type === 'ocean' ? (snapshot.asset.heightOffsetM ?? 0) : 0);
  const baseHeightM =
    requireWaterValue(snapshot.worldMatrixM[5]) * localY +
    requireWaterValue(snapshot.worldMatrixM[13]);
  return ok(
    Object.freeze({
      worldId: context.worldId,
      worldIdentity: context.worldIdentity,
      bodyGuid: snapshot.guid,
      ...(snapshot.asset.type !== 'river' && snapshot.asset.waveSetGuid
        ? { waveSetGuid: snapshot.asset.waveSetGuid }
        : {}),
      bodyGeneration: snapshot.sceneGeneration,
      zoneGeneration: snapshot.binding.kind === 'bound' ? snapshot.binding.zoneGeneration : 0,
      waveSet: waveClosure.value.waveSet,
      timeSeconds: context.timeSeconds,
      previousTimeSeconds: context.previousTimeSeconds,
      baseHeightM,
      tileOriginWorldXZ: context.tileOriginWorldXZ ?? waterBodyWaveOriginXZ(snapshot),
      tileLengthM: WATER_WAVE_LWC_TILE_LENGTH_M,
      heightSource: fixedBodyHeightSource(snapshot, context.heightSource),
      ...(context.dynamicBoundsCenterExtentXZ === undefined
        ? {}
        : {
            dynamicBoundsCenterExtentXZ: Object.freeze([
              ...context.dynamicBoundsCenterExtentXZ,
            ]) as typeof context.dynamicBoundsCenterExtentXZ,
          }),
      supportsWaves: waveClosure.value.supportsWaves,
      usesFlatSurfaceHeight: snapshot.asset.type !== 'river',
      meshEdgeOverlayEnabled: context.meshEdgeOverlayEnabled ?? false,
      ...(context.bakedGrid === undefined ? {} : { bakedGrid: context.bakedGrid }),
    }),
  );
}

function cookWave(wave: WaterWaveSource): CookedGerstnerWave | undefined {
  if (!validWaterWaveSource(wave)) return undefined;
  const magnitude = Math.hypot(wave.directionXZ[0], wave.directionXZ[1]);
  if (!finite(magnitude)) return undefined;
  const kPerM = (Math.PI * 2) / wave.wavelengthM;
  const cooked: CookedGerstnerWave = {
    directionXZ: [wave.directionXZ[0] / magnitude, wave.directionXZ[1] / magnitude],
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

export function waterWaveDepthAttenuation(depthM: number, depthMaskM: number): number {
  return depthMaskM > 0 ? 1 - Math.exp(-Math.max(depthM, 0) / (depthMaskM / 2)) : 1;
}

export type GerstnerEvaluation = Readonly<{
  displacementM: Vec3;
  normalYUp: Vec3;
  velocityMPerSec: Vec3;
}>;

function waveCosine(
  x: number,
  z: number,
  timeSeconds: number,
  wave: CookedGerstnerWave,
  sample?: { phase: number; sine: number; cosine: number },
): number {
  const tile = WATER_WAVE_LWC_TILE_LENGTH_M;
  const offsetX = x - Math.floor(x / tile + 0.5) * tile;
  const offsetZ = z - Math.floor(z / tile + 0.5) * tile;
  const phase =
    (offsetX * wave.directionXZ[0] + offsetZ * wave.directionXZ[1]) * wave.kPerM -
    wave.omegaPerSec * timeSeconds;
  if (sample) {
    sample.phase = phase;
    sample.sine = Math.sin(phase);
  }
  let cosine = Math.cos(phase);
  const borderX = tile * 0.5 - Math.abs(offsetX);
  const borderZ = tile * 0.5 - Math.abs(offsetZ);
  if (borderX < WATER_WAVE_EDGE_BLEND_WIDTH_M || borderZ < WATER_WAVE_EDGE_BLEND_WIDTH_M) {
    const blend =
      Math.max(0, Math.min(1, borderX / WATER_WAVE_EDGE_BLEND_WIDTH_M)) *
      Math.max(0, Math.min(1, borderZ / WATER_WAVE_EDGE_BLEND_WIDTH_M));
    const blendPhase =
      (borderX * wave.directionXZ[0] + borderZ * wave.directionXZ[1]) * wave.kPerM -
      wave.omegaPerSec * timeSeconds;
    if (sample) {
      const edgeSine = Math.sin(blendPhase);
      sample.sine = edgeSine + (sample.sine - edgeSine) * blend;
    }
    const edgeCosine = Math.cos(blendPhase);
    cosine = edgeCosine + (cosine - edgeCosine) * blend;
  }
  if (sample) sample.cosine = cosine;
  return cosine;
}

const normalizeVec3 = (x: number, y: number, z: number): Vec3 => {
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
};

export function evaluateGerstnerWavesGpuForward(input: {
  readonly waves: readonly CookedGerstnerWave[];
  readonly positionXZ: Vec2;
  readonly timeSeconds: number;
  readonly depthM: number;
  readonly depthMaskM: number;
}): GerstnerEvaluation {
  const attenuation = waterWaveDepthAttenuation(input.depthM, input.depthMaskM);
  let dx = 0,
    dy = 0,
    dz = 0,
    vx = 0,
    vy = 0,
    vz = 0,
    nx = 0,
    ny = 0,
    nz = 0;
  const trig = { phase: 0, sine: 0, cosine: 0 };
  for (const wave of input.waves) {
    waveCosine(input.positionXZ[0], input.positionXZ[1], input.timeSeconds, wave, trig);
    const { sine, cosine } = trig;
    const amplitude = wave.amplitudeM * attenuation;
    const horizontal = -wave.gpuQ * amplitude * sine;
    const velocity = wave.gpuQ * amplitude * wave.omegaPerSec * cosine;
    const [dirX, dirZ] = wave.directionXZ;
    dx += horizontal * dirX;
    dz += horizontal * dirZ;
    dy += amplitude * cosine;
    vx += velocity * dirX;
    vy += amplitude * wave.omegaPerSec * sine;
    vz += velocity * dirZ;
    const wka = amplitude * wave.kPerM;
    nx += sine * wka * dirX;
    ny +=
      cosine * wave.steepness * Math.max(0, Math.min(1, (wave.amplitudeM * 50) / wave.wavelengthM));
    nz += sine * wka * dirZ;
  }
  return Object.freeze({
    displacementM: [dx, dy, dz],
    normalYUp: normalizeVec3(nx, 1 - ny, nz),
    velocityMPerSec: [vx, vy, vz],
  });
}

export function evaluateGerstnerWavesCpuSimple(
  input: Parameters<typeof evaluateGerstnerWavesGpuForward>[0],
): number {
  const attenuation = waterWaveDepthAttenuation(input.depthM, input.depthMaskM);
  return input.waves.reduce(
    (height, wave) =>
      height +
      wave.amplitudeM *
        attenuation *
        waveCosine(input.positionXZ[0], input.positionXZ[1], input.timeSeconds, wave),
    0,
  );
}

export function evaluateGerstnerWavesCpuFull(
  input: Parameters<typeof evaluateGerstnerWavesGpuForward>[0],
): GerstnerEvaluation {
  const attenuation = waterWaveDepthAttenuation(input.depthM, input.depthMaskM);
  let height = 0,
    nx = 0,
    nz = 0,
    vx = 0,
    vy = 0,
    vz = 0;
  const sample = { phase: 0, sine: 0, cosine: 0 };
  const shifted = { phase: 0, sine: 0, cosine: 0 };
  for (const wave of input.waves) {
    waveCosine(input.positionXZ[0], input.positionXZ[1], input.timeSeconds, wave, sample);
    const amplitude = wave.amplitudeM * attenuation;
    const hSpeed = wave.cpuQM * attenuation * wave.omegaPerSec;
    const vSpeed = amplitude * wave.omegaPerSec;
    const [dirX, dirZ] = wave.directionXZ;
    if (wave.cpuQM !== 0) {
      const twoPi = Math.PI * 2;
      const mapped =
        sample.phase >= 0 ? sample.phase % twoPi : twoPi - Math.abs(sample.phase % twoPi);
      const firstHalf = mapped < Math.PI;
      const probe = firstHalf ? wave.cpuQM : -wave.cpuQM;
      waveCosine(
        input.positionXZ[0] + probe * dirX,
        input.positionXZ[1] + probe * dirZ,
        input.timeSeconds,
        wave,
        shifted,
      );
      const sourceX = -wave.cpuQM * sample.sine;
      const probeX = -wave.cpuQM * shifted.sine + probe;
      const denom = firstHalf ? probeX - sourceX : sourceX - probeX;
      const amount = -(firstHalf ? sourceX : probeX) / (denom > 0 ? denom : 1);
      const lerp = (a: number, b: number) => a + (b - a) * amount;
      const a = firstHalf ? sample : shifted;
      const b = firstHalf ? shifted : sample;
      const slopeA = a.sine * wave.amplitudeM * wave.kPerM;
      const slopeB = b.sine * wave.amplitudeM * wave.kPerM;
      height += lerp(amplitude * a.cosine, amplitude * b.cosine);
      nx += lerp(slopeA * dirX, slopeB * dirX);
      nz += lerp(slopeA * dirZ, slopeB * dirZ);
      vx += lerp(hSpeed * a.cosine * dirX, hSpeed * b.cosine * dirX);
      vy += lerp(vSpeed * a.sine, vSpeed * b.sine);
      vz += lerp(hSpeed * a.cosine * dirZ, hSpeed * b.cosine * dirZ);
    } else {
      const slope = sample.sine * wave.amplitudeM * wave.kPerM;
      height += amplitude * sample.cosine;
      nx += slope * dirX;
      nz += slope * dirZ;
      vx += hSpeed * sample.cosine * dirX;
      vy += vSpeed * sample.sine;
      vz += hSpeed * sample.cosine * dirZ;
    }
  }
  return Object.freeze({
    displacementM: [0, height, 0],
    normalYUp: normalizeVec3(nx, 1, nz),
    velocityMPerSec: [vx, vy, vz],
  });
}

const bodyOwnerKey = (body: WaterWaveUploadBody) =>
  waterBodyOwnerKey(body.worldIdentity, body.bodyGuid, body.bodyGeneration, body.zoneGeneration);

const bodyWaveSetKey = (body: WaterWaveUploadBody) =>
  JSON.stringify([body.waveSetGuid ?? '', body.waveSet.inputDigest]);

const validUploadBody = (b: WaterWaveUploadBody): boolean =>
  Number.isSafeInteger(b.worldId) &&
  b.worldId >= 0 &&
  typeof b.worldIdentity === 'string' &&
  b.worldIdentity.length > 0 &&
  b.bodyGuid.length > 0 &&
  typeof b.supportsWaves === 'boolean' &&
  (b.waveSetGuid === undefined || b.waveSetGuid.length > 0) &&
  (!b.supportsWaves || Boolean(b.waveSetGuid)) &&
  [
    b.timeSeconds,
    b.previousTimeSeconds,
    b.baseHeightM,
    ...b.tileOriginWorldXZ,
    b.tileLengthM,
    b.waveSet.depthMaskM,
    b.waveSet.maxWaveHeightM,
  ].every(Number.isFinite) &&
  b.tileLengthM === WATER_WAVE_LWC_TILE_LENGTH_M &&
  b.waveSet.depthMaskM >= 0 &&
  b.waveSet.maxWaveHeightM >= 0 &&
  Boolean(b.heightSource) &&
  validHeightSource(b.heightSource) &&
  sha256Hex(b.waveSet.inputDigest) &&
  b.waveSet.waves.every(validCookedWave);

type SharedWaveSet = {
  readonly waveSet: CookedGerstnerWaveSet;
  readonly signature: string;
  firstWave?: number;
};

function admitUploadBodies(
  ordered: readonly WaterWaveUploadBody[],
  sharedWaveSets: Map<string, SharedWaveSet>,
): Result<void, WaterError> {
  const seen = new Set<string>();
  for (const body of ordered) {
    const key = bodyOwnerKey(body);
    if (seen.has(key))
      return invalid(
        'unique World/body owner keys in a wave upload view',
        'deduplicate scene body identities before upload',
        { bodyGuid: key },
      );
    seen.add(key);
    if (!validDynamicBounds(body.dynamicBoundsCenterExtentXZ))
      return invalid(
        'finite float32 Zone/view bounds with positive extents',
        'publish the exact accepted Zone/view bounds or omit bounds for an unbound Body',
        { bodyGuid: key },
      );
    if (!u32(body.bodyGeneration) || !u32(body.zoneGeneration))
      return invalid(
        'body and Zone generations representable as unsigned 32-bit values',
        'reconcile the body and Zone snapshots before wave upload',
        { bodyGuid: key, bodyGeneration: body.bodyGeneration, zoneGeneration: body.zoneGeneration },
      );
    if (
      ![
        body.timeSeconds,
        body.previousTimeSeconds,
        body.baseHeightM,
        ...body.tileOriginWorldXZ,
      ].every(gpuFinite)
    )
      return invalid(
        'body times, base height and tile origin representable in the float32 shader ABI',
        'rebase the view origin before uploading wave data',
        { bodyGuid: key },
      );
    if (body.supportsWaves) {
      const wsKey = bodyWaveSetKey(body);
      const signature = canonicalJson(body.waveSet);
      const shared = sharedWaveSets.get(wsKey);
      if (shared && shared.signature !== signature)
        return invalid(
          'one immutable cooked WaveSet closure per WaveSet GUID and content digest in a view',
          'reconcile shared WaveSet references before building wave ranges',
          {
            worldId: body.worldId,
            waveSetGuid: body.waveSetGuid,
            waveSetDigest: body.waveSet.inputDigest,
            bodyGuid: body.bodyGuid,
          },
        );
      if (!shared) sharedWaveSets.set(wsKey, { waveSet: body.waveSet, signature });
    }
  }
  return ok(undefined);
}

function appendBakedBodySource(
  body: WaterWaveUploadBody,
  bodyIndex: number,
  bakedDescriptors: Uint8Array,
  bakedSamples: number[],
  bakedSources: WaterBakedUploadSource[],
): Result<void, WaterError> {
  if (body.bakedGrid === undefined && body.heightSource.kind !== 'baked') return ok(undefined);
  const grid = body.bakedGrid;
  const cellCount = grid ? grid.width * grid.height : 0;
  if (
    !grid ||
    !Number.isSafeInteger(grid.width) ||
    !Number.isSafeInteger(grid.height) ||
    grid.width < 3 ||
    grid.height < 3 ||
    !Number.isSafeInteger(cellCount) ||
    cellCount * 4 !== grid.samples.length ||
    cellCount > 4294967295 ||
    ![...grid.originXZ, grid.originY, ...grid.spacingXZ].every(gpuFinite) ||
    grid.spacingXZ.some((value) => value <= 0) ||
    Array.from(grid.samples).some((value) => !gpuFinite(value)) ||
    bakedSamples.length / 4 + cellCount > 4294967295
  )
    return invalid(
      'a finite, dimensionally valid Baked grid for every Baked source body',
      'publish a valid grid from the accepted body generation before wave upload',
      { bodyGuid: bodyOwnerKey(body), bodyGeneration: body.bodyGeneration },
    );
  const accepted = snapshotWaterBakedQueryGrid(grid);
  const offset = bakedSamples.length / 4;
  const base = bodyIndex * WATER_BAKED_DESCRIPTOR_STRIDE_BYTES;
  const view = new DataView(bakedDescriptors.buffer);
  writeF32(view, base, [
    accepted.originXZ[0],
    accepted.originXZ[1],
    accepted.spacingXZ[0],
    accepted.spacingXZ[1],
    accepted.originY,
    0,
    0,
    0,
  ]);
  writeU32(view, base + 32, [accepted.width, accepted.height, offset, 1]);
  for (const sample of accepted.samples) bakedSamples.push(sample);
  const sampleStart = offset * 16;
  bakedSources.push(
    Object.freeze({
      bodyIndex,
      worldIdentity: body.worldIdentity,
      bodyGuid: body.bodyGuid,
      bodyGeneration: body.bodyGeneration,
      zoneGeneration: body.zoneGeneration,
      descriptorRange: Object.freeze([
        base,
        base + WATER_BAKED_DESCRIPTOR_STRIDE_BYTES,
      ]) as readonly [number, number],
      sampleRange: Object.freeze([sampleStart, sampleStart + cellCount * 16]) as readonly [
        number,
        number,
      ],
      ...(accepted.lineage === undefined ? {} : { lineage: accepted.lineage }),
    }),
  );
  return ok(undefined);
}

export function buildWaterWaveUploadPlan(
  bodies: readonly WaterWaveUploadBody[],
): Result<WaterWaveUploadPlan, WaterError> {
  if (!bodies.every(validUploadBody))
    return invalid(
      'valid per-view body snapshots, finite time/LWC inputs, an explicit height source and the configured meter tile length',
      'reconcile body ownership and admit the fixed or same-generation WaterInfo/Baked source before wave upload',
    );
  const ordered = [...bodies].sort((a, b) => {
    const ka = bodyOwnerKey(a),
      kb = bodyOwnerKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const sharedWaveSets = new Map<string, SharedWaveSet>();
  const admitted = admitUploadBodies(ordered, sharedWaveSets);
  if (!admitted.ok) return admitted;
  const waves: CookedGerstnerWave[] = [];
  for (const [key, shared] of [...sharedWaveSets].sort(([a], [b]) => a.localeCompare(b))) {
    if (shared.waveSet.waves.length > WATER_WAVE_UPLOAD_CAPACITY)
      return err({
        code: 'wave-upload-capacity-exceeded',
        expected: `at most ${WATER_WAVE_UPLOAD_CAPACITY} waves in one unique WaveSet asset`,
        hint: 'reduce the WaveSet wave count; the engine never truncates an uploaded asset range',
        detail: {
          waveSetKey: key,
          waveCount: shared.waveSet.waves.length,
          capacity: WATER_WAVE_UPLOAD_CAPACITY,
        },
      } as WaterError);
    shared.firstWave = waves.length;
    waves.push(...shared.waveSet.waves);
  }
  const bodyData: WaterBodyData[] = [];
  const bodyIndices = new Map<string, number>();
  const bodyZoneGenerations = new Map<string, number>();
  const bakedDescriptors = new Uint8Array(
    Math.max(1, ordered.length) * WATER_BAKED_DESCRIPTOR_STRIDE_BYTES,
  );
  const bakedSamples: number[] = [];
  const bakedSources: WaterBakedUploadSource[] = [];
  for (const body of ordered) {
    const shared = body.supportsWaves ? sharedWaveSets.get(bodyWaveSetKey(body)) : undefined;
    const highX = Math.floor(body.tileOriginWorldXZ[0] / body.tileLengthM + 0.5) * body.tileLengthM;
    const highZ = Math.floor(body.tileOriginWorldXZ[1] / body.tileLengthM + 0.5) * body.tileLengthM;
    const lowX = body.tileOriginWorldXZ[0] - highX;
    const lowZ = body.tileOriginWorldXZ[1] - highZ;
    if (![highX, highZ, lowX, lowZ].every(gpuFinite))
      return invalid(
        'high/low LWC tile origin parts representable in float32',
        'rebase the view origin before preparing wave uploads',
        { bodyGuid: bodyOwnerKey(body), tileOriginWorldXZ: body.tileOriginWorldXZ },
      );
    const baked = appendBakedBodySource(
      body,
      bodyData.length,
      bakedDescriptors,
      bakedSamples,
      bakedSources,
    );
    if (!baked.ok) return baked;
    const key = bodyOwnerKey(body);
    bodyIndices.set(key, bodyData.length);
    bodyZoneGenerations.set(key, body.zoneGeneration);
    bodyData.push(
      Object.freeze<WaterBodyData>({
        firstWave: shared?.firstWave ?? waves.length,
        waveCount: shared?.waveSet.waves.length ?? 0,
        bodyGeneration: body.bodyGeneration,
        flags:
          (body.supportsWaves ? 1 : 0) |
          (body.usesFlatSurfaceHeight ? 2 : 0) |
          (body.meshEdgeOverlayEnabled ? 4 : 0),
        timeSeconds: body.timeSeconds,
        previousTimeSeconds: body.previousTimeSeconds,
        depthMaskM: body.waveSet.depthMaskM,
        maxWaveHeightM: body.waveSet.maxWaveHeightM,
        tileOriginHighXZ: [highX, highZ],
        tileOriginLowXZ: [lowX, lowZ],
        tileLengthM: body.tileLengthM,
        edgeBlendWidthM: WATER_WAVE_EDGE_BLEND_WIDTH_M,
        baseHeightM: body.baseHeightM,
        heightSource: body.heightSource,
        ...(body.dynamicBoundsCenterExtentXZ === undefined
          ? {}
          : {
              dynamicBoundsCenterExtentXZ: Object.freeze([
                ...body.dynamicBoundsCenterExtentXZ,
              ]) as typeof body.dynamicBoundsCenterExtentXZ,
            }),
      }),
    );
  }
  return ok(
    Object.freeze({
      bodyData: Object.freeze(bodyData),
      waves: Object.freeze(waves),
      bodyBuffer: packWaterBodyData(bodyData),
      waveBuffer: packCookedGerstnerWaves(waves),
      bodyIndices,
      bodyZoneGenerations,
      bakedDescriptorBuffer: bakedDescriptors,
      bakedSamplesBuffer: new Uint8Array(new Float32Array(bakedSamples).buffer),
      bakedSources: Object.freeze(bakedSources),
    }),
  );
}

function writeF32(view: DataView, base: number, values: readonly number[]): void {
  for (let i = 0; i < values.length; i++) view.setFloat32(base + i * 4, values[i] as number, true);
}
function writeU32(view: DataView, base: number, values: readonly number[]): void {
  for (let i = 0; i < values.length; i++) view.setUint32(base + i * 4, values[i] as number, true);
}

function packWaterBodyData(rows: readonly WaterBodyData[]): Uint8Array {
  const bytes = new Uint8Array(rows.length * WATER_BODY_DATA_STRIDE_BYTES);
  const view = new DataView(bytes.buffer);
  rows.forEach((row, index) => {
    const base = index * WATER_BODY_DATA_STRIDE_BYTES;
    writeU32(view, base, [row.firstWave, row.waveCount, row.bodyGeneration, row.flags]);
    const hs = row.heightSource;
    const sourceKind = hs.kind === 'fixed' ? 0 : hs.kind === 'water-info' ? 1 : 2;
    writeF32(view, base + 16, [
      row.timeSeconds,
      row.previousTimeSeconds,
      row.depthMaskM,
      row.maxWaveHeightM,
      ...row.tileOriginHighXZ,
      0,
      0,
      ...row.tileOriginLowXZ,
      0,
      0,
      row.tileLengthM,
      row.edgeBlendWidthM,
      row.baseHeightM,
      0,
      hs.fixedHeightM,
      hs.fixedDepthM,
      hs.fixedVelocityXZ[0],
      hs.fixedVelocityXZ[1],
    ]);
    writeU32(view, base + 96, [
      (row.flags & 1) | (sourceKind << 1),
      hs.kind === 'fixed' ? 0 : hs.zoneIndex,
      hs.kind === 'fixed' ? 0 : hs.slice,
      0,
    ]);
    if (row.dynamicBoundsCenterExtentXZ)
      writeF32(view, base + 112, row.dynamicBoundsCenterExtentXZ);
  });
  return bytes;
}

function packCookedGerstnerWaves(waves: readonly CookedGerstnerWave[]): Uint8Array {
  const bytes = new Uint8Array(waves.length * WATER_GERSTNER_WAVE_STRIDE_BYTES);
  const view = new DataView(bytes.buffer);
  waves.forEach((w, index) => {
    writeF32(view, index * WATER_GERSTNER_WAVE_STRIDE_BYTES, [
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
      0,
      0,
    ]);
  });
  return bytes;
}
