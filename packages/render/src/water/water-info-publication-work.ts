import type { MaterialRenderState, TerrainAsset } from '@forgeax/engine-types';
import {
  snapshotWaterBakedQueryGrid,
  validateWaterAsset,
  type WaterDependencyLoadFailure,
  type WaterInfoContext,
  type WaterSystem,
  type WaterWaveUploadBody,
  type WaterWaveUploadPlan,
  type WaterZoneSnapshot,
  waterBodyOwnerKey,
} from '@forgeax/engine-water';
import { requireWaterValue, type WaterDependencyMeshView } from '@forgeax/engine-water/internal';
import { type RenderError, RenderFeatureStageFailedError } from '../errors/render';
import type { WaterGpuMeshZone } from './gpu-mesh-source';

export const WATER_INFO_FEATURE_IDENTITY = 'water-info-producer';
export const MAX_VELOCITY_M_PER_SEC = 10.24;
export const UNDERGROUND_DILATION_OFFSET_M = 0.64;

export interface WaterInfoTriangleSource {
  readonly mesh: WaterDependencyMeshView;
  readonly worldMatrixM: readonly number[];
  readonly kind: 'water' | 'dilation';
  readonly flowXZByVertex?: Float32Array;
}

export interface WaterInfoTerrainSource {
  readonly terrain: TerrainAsset;
  readonly worldMatrixM: readonly number[];
}

function transformPoint(
  m: readonly number[],
  x: number,
  y: number,
  z: number,
): readonly [number, number, number] {
  return [
    requireWaterValue(m[0]) * x +
      requireWaterValue(m[4]) * y +
      requireWaterValue(m[8]) * z +
      requireWaterValue(m[12]),
    requireWaterValue(m[1]) * x +
      requireWaterValue(m[5]) * y +
      requireWaterValue(m[9]) * z +
      requireWaterValue(m[13]),
    requireWaterValue(m[2]) * x +
      requireWaterValue(m[6]) * y +
      requireWaterValue(m[10]) * z +
      requireWaterValue(m[14]),
  ];
}

export function waterInfoRasterProjection(
  context: Pick<WaterInfoContext, 'centerXZ' | 'extentXZ' | 'groundYMinM' | 'waterYMinM'>,
  captureZM: number,
) {
  const depth = Math.max(captureZM - Math.min(context.groundYMinM, context.waterYMinM), 1e-6);
  const [width, height] = context.extentXZ;
  const minX = context.centerXZ[0] - width * 0.5;
  const minZ = context.centerXZ[1] - height * 0.5;
  return (out: number[], point: readonly [number, number, number], flowX = 0, flowZ = 0) => {
    const x = Math.fround(point[0]),
      y = Math.fround(point[1]),
      z = Math.fround(point[2]);
    const distance = captureZM - y;
    out.push(
      ((x - minX) / width) * 2 - 1,
      1 - ((z - minZ) / height) * 2,
      Math.max(0, Math.min(1, distance / depth)),
      distance,
      flowX,
      flowZ,
    );
  };
}

export function appendWaterInfoMeshVertices(
  out: number[],
  source: WaterInfoTriangleSource,
  project: ReturnType<typeof waterInfoRasterProjection>,
): void {
  if (source.worldMatrixM.length !== 16) return;
  const { position, indices, submeshes } = source.mesh;
  const flow = source.flowXZByVertex;
  for (const submesh of submeshes) {
    if (submesh.topology !== 'triangle-list') continue;
    const start = submesh.indexOffset,
      end = start + submesh.indexCount;
    if (start < 0 || end > indices.length || submesh.indexCount % 3 !== 0) continue;
    for (let i = start; i < end; i += 3) {
      const first = out.length;
      for (let corner = 0; corner < 3; corner++) {
        const vertex = requireWaterValue(indices[i + corner]);
        if (vertex >= position.count) {
          out.length = first;
          break;
        }
        const offset = position.offset + vertex * position.stride;
        const point = transformPoint(
          source.worldMatrixM,
          requireWaterValue(position.data[offset]),
          requireWaterValue(position.data[offset + 1]),
          requireWaterValue(position.data[offset + 2]),
        );
        if (!point.every(Number.isFinite)) {
          out.length = first;
          break;
        }
        const f = vertex * 2;
        if (flow !== undefined && f + 1 < flow.length) project(out, point, flow[f], flow[f + 1]);
        else project(out, point);
      }
    }
  }
}

export function appendWaterInfoGroundVertices(
  out: number[],
  { terrain, worldMatrixM }: WaterInfoTerrainSource,
  project: ReturnType<typeof waterInfoRasterProjection>,
): void {
  const point = (x: number, z: number) =>
    transformPoint(
      worldMatrixM,
      x * terrain.spacing,
      requireWaterValue(terrain.heights[z * terrain.columns + x]),
      z * terrain.spacing,
    );
  for (let z = 0; z < terrain.rows - 1; z++)
    for (let x = 0; x < terrain.columns - 1; x++) {
      const a = point(x, z),
        b = point(x + 1, z),
        c = point(x, z + 1),
        d = point(x + 1, z + 1);
      project(out, a);
      project(out, b);
      project(out, c);
      project(out, b);
      project(out, d);
      project(out, c);
    }
}

export interface WaterInfoDescriptorRow {
  readonly ownerKey: string;
  readonly worldId: number;
  readonly worldIdentity: string;
  readonly bodyGuid: string;
  readonly bodyGeneration: number;
  readonly outputGeneration: number;
  readonly zoneGuid: string;
  readonly zoneGeneration: number;
  readonly deviceGeneration: number;
  readonly frameGeneration: number;
  readonly targetName: string;
  readonly targetFormat: 'rgba16float' | 'rgba32float';
  readonly slice: number;
  readonly descriptor: Uint8Array;
  readonly context: WaterInfoContext;
}

export type WaterInfoSourceAvailability = Readonly<{
  bodyGuid: string;
  bodyGeneration: number;
  field: string;
  guid?: string;
}> &
  (
    | Readonly<{ kind: 'pending'; guid: string }>
    | Readonly<{ kind: 'failed'; failure: WaterDependencyLoadFailure }>
    | Readonly<{ kind: 'missing' }>
    | Readonly<{ kind: 'incompatible'; actualKind?: string }>
  );

export interface WaterInfoFramePublication {
  readonly viewIdentity: string;
  readonly frameGeneration: number;
  readonly deviceGeneration: number;
  readonly graphResourceVersion: string;
  readonly targets: readonly Readonly<{
    targetName: string;
    targetFormat: 'rgba16float' | 'rgba32float';
    bank: 0 | 1;
    epoch: number;
    write: boolean;
    sourceDigest: string;
    contentFrameGeneration: number;
    width: number;
    height: number;
    layers: number;
    graphResourceVersion: string;
  }>[];
  readonly rows: ReadonlyMap<string, WaterInfoDescriptorRow>;
  readonly waterInfoAvailability: ReadonlyMap<string, WaterInfoSourceAvailability>;
  readonly waveBodies: readonly WaterWaveUploadBody[];
  readonly waveUploadPlan: WaterWaveUploadPlan;
  /** Flat target cohorts still consumed by accepted CPU mesh proxies. */
  readonly bindingSnapshots?: readonly WaterInfoBindingSnapshot[];
  readonly gpuMeshes?: readonly WaterGpuMeshZone[];
}

export type WaterInfoBindingSnapshot = Pick<
  WaterInfoFramePublication,
  'targets' | 'rows' | 'waveBodies' | 'waveUploadPlan'
>;

export type WaterInfoPublicationContext = Omit<
  WaterInfoContext,
  'slice' | 'deviceGeneration' | 'frameGeneration' | 'graphResourceVersion'
>;

export type WaterInfoPublicationWaveBody = Omit<WaterWaveUploadBody, 'heightSource'> & {
  readonly heightSource: Omit<WaterWaveUploadBody['heightSource'], 'zoneIndex' | 'slice'>;
};

export interface WaterInfoWaterDraw {
  readonly bodyGuid: string;
  readonly bodyGeneration: number;
  readonly firstVertex: number;
  readonly vertexCount: number;
  readonly material?: {
    readonly handle: number;
    readonly revision: number;
    readonly shader: string;
    readonly bindings: 'group-0' | 'render-material';
    readonly renderState: MaterialRenderState;
  };
}

export interface WaterInfoPublicationInput {
  readonly kind: 'forgeax-water-info-input';
  readonly version: 6;
  readonly sourceSession: string;
  readonly sourceFrameGeneration: number;
  readonly views: readonly WaterInfoPublicationInputView[];
}

export interface WaterInfoPublicationInputView {
  readonly viewIdentity: string;
  readonly sourceFrameGeneration: number;
  readonly gpuMeshes: readonly Omit<WaterGpuMeshZone, 'mesh' | 'indexCount'>[];
  readonly captures: readonly Readonly<{
    readonly worldId: number;
    readonly worldIdentity: string;
    readonly zoneGuid: string;
    readonly zone: WaterZoneSnapshot;
    readonly groundGeneration?: number;
    readonly context: WaterInfoPublicationContext;
    readonly captureZM: number;
    readonly waterVertices: Float32Array;
    readonly waterDraws?: readonly WaterInfoWaterDraw[];
    readonly groundVertices: Float32Array;
    readonly dilationVertices: Float32Array;
  }>[];
  readonly bodies: readonly (Readonly<{
    readonly ownerKey: string;
    readonly worldId: number;
    readonly worldIdentity: string;
    readonly bodyGuid: string;
    readonly bodyGeneration: number;
    readonly outputGeneration: number;
    readonly zoneGeneration: number;
    readonly waveBody: WaterInfoPublicationWaveBody;
  }> &
    (
      | Readonly<{
          kind: 'water-info';
          zoneGuid: string;
          targetFormat: 'rgba16float' | 'rgba32float';
        }>
      | Readonly<{
          kind: 'independent';
          zoneGuid?: never;
          targetFormat?: never;
          waterInfoAvailability?: WaterInfoSourceAvailability;
        }>
    ))[];
  readonly meshOwners: readonly WaterMeshProxyRef[];
  readonly meshCandidates: readonly Readonly<{
    readonly worldId: number;
    readonly worldIdentity: string;
    readonly zoneGuid: string;
    readonly zoneGeneration: number;
    readonly waterInfoFormat: 'rgba16float' | 'rgba32float';
    readonly viewIdentity: string;
    readonly publicationGeneration: number;
    readonly sourceGenerations: Readonly<Record<string, number>>;
    readonly waterMeshOutputGenerations: Readonly<Record<string, number>>;
    readonly owners: readonly Readonly<{ bodyGuid: string; bodyGeneration: number }>[];
  }>[];
}

export interface WaterInfoSourceFeedback {
  readonly kind: 'forgeax-water-info-submitted';
  readonly sourceSession: string;
  readonly sourceFrameGeneration: number;
  readonly views: readonly Readonly<{
    readonly viewIdentity: string;
    readonly receiverFrameGeneration: number;
    readonly deviceGeneration: number;
    readonly targets: readonly Readonly<{
      readonly targetName: string;
      readonly targetFormat: 'rgba16float' | 'rgba32float';
      readonly sourceDigest: string;
      readonly write: boolean;
    }>[];
    readonly bodies: readonly Readonly<{
      readonly ownerKey: string;
      readonly bodyGeneration: number;
      readonly outputGeneration: number;
      readonly zoneGeneration: number;
    }>[];
    readonly meshCandidates: readonly Readonly<{
      readonly worldIdentity: string;
      readonly zoneGuid: string;
      readonly zoneGeneration: number;
      readonly publicationGeneration: number;
    }>[];
  }>[];
}

export const targetFormatForContext = (
  format: WaterInfoContext['format'],
): 'rgba16float' | 'rgba32float' => (format === 'rgba32f' ? 'rgba32float' : 'rgba16float');

export function waterInfoTargetDigest(
  captures: readonly Readonly<{
    zoneGuid: string;
    context: Pick<WaterInfoPublicationContext, 'sourceDigest' | 'format'>;
  }>[],
  targetFormat: 'rgba16float' | 'rgba32float',
): string {
  const rows: string[] = [];
  for (const capture of captures) {
    if (targetFormatForContext(capture.context.format) === targetFormat)
      rows.push(JSON.stringify([capture.zoneGuid, capture.context.sourceDigest]));
  }
  return `[${rows.sort().join(',')}]`;
}

const freezeTuple = <T extends readonly unknown[]>(values: T): T =>
  Object.freeze([...values]) as unknown as T;

const freezeWave = <T extends { readonly directionXZ: readonly [number, number] }>(wave: T): T =>
  Object.freeze({ ...wave, directionXZ: freezeTuple(wave.directionXZ) });

const freezeHeightSource = <T extends { readonly fixedVelocityXZ: readonly [number, number] }>(
  source: T,
): T => Object.freeze({ ...source, fixedVelocityXZ: freezeTuple(source.fixedVelocityXZ) });

export function cloneWaterWaveUploadBody(body: WaterWaveUploadBody): WaterWaveUploadBody {
  const waveSet = Object.freeze({
    ...body.waveSet,
    waves: Object.freeze(body.waveSet.waves.map(freezeWave)),
  });
  return Object.freeze({
    ...body,
    waveSet,
    heightSource: freezeHeightSource(body.heightSource),
    tileOriginWorldXZ: freezeTuple(body.tileOriginWorldXZ),
    ...(body.dynamicBoundsCenterExtentXZ === undefined
      ? {}
      : { dynamicBoundsCenterExtentXZ: freezeTuple(body.dynamicBoundsCenterExtentXZ) }),
    ...(body.bakedGrid === undefined
      ? {}
      : { bakedGrid: snapshotWaterBakedQueryGrid(body.bakedGrid) }),
  });
}

type WaterInfoPublicationTarget = WaterInfoFramePublication['targets'][number];

type WaterInfoTargetRosterEntry = Pick<
  WaterInfoPublicationTarget,
  'targetName' | 'targetFormat' | 'write'
>;

/** @internal Shared roster contract for receiver submission and source acknowledgment. */
export function waterInfoTargetRosterIsValid(
  targets: readonly WaterInfoTargetRosterEntry[],
): boolean {
  if (!Array.isArray(targets)) return false;
  const targetNames = new Set<string>();
  const writableFormats = new Set<string>();
  for (const target of targets) {
    if (
      !isWaterInfoWireRecord(target) ||
      !isNonEmptyWireString(target.targetName) ||
      !isWireWaterInfoFormat(target.targetFormat) ||
      typeof target.write !== 'boolean' ||
      targetNames.has(target.targetName) ||
      (target.write && writableFormats.has(target.targetFormat))
    )
      return false;
    targetNames.add(target.targetName);
    if (target.write) writableFormats.add(target.targetFormat);
  }
  return true;
}

type WaterMeshProxyOwner = ReturnType<WaterSystem['waterMeshOwnerRoster']>[number];

export type WaterMeshProxyRef = Readonly<{
  worldId: number;
  worldIdentity: string;
  timeSeconds: number;
  owner: WaterMeshProxyOwner;
}>;

type WaterInfoWireRecord = Record<string, unknown>;

export function isWaterInfoWireRecord(value: unknown): value is WaterInfoWireRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isNonEmptyWireString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isNonNegativeWireInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isWaterInfoWireGeneration(value: unknown): value is number {
  return isNonNegativeWireInteger(value) && value <= 0xffffffff;
}

function isFiniteWireNumber(value: unknown): value is number {
  return Number.isFinite(value);
}

function isWireFiniteArray(value: unknown, length: number): value is number[] {
  return Array.isArray(value) && value.length === length && finiteWireElements(value);
}

function finiteWireElements(values: ArrayLike<unknown>): boolean {
  for (let i = 0; i < values.length; i++) if (!Number.isFinite(values[i])) return false;
  return true;
}

export function isWireWaterInfoFormat(value: unknown): value is 'rgba16float' | 'rgba32float' {
  return value === 'rgba16float' || value === 'rgba32float';
}

const isPositiveWireInteger = (value: unknown): value is number =>
  isNonNegativeWireInteger(value) && value > 0;
const isNonNegativeWireNumber = (value: unknown): value is number =>
  isFiniteWireNumber(value) && value >= 0;
const isPositiveWireNumber = (value: unknown): value is number =>
  isFiniteWireNumber(value) && value > 0;
const isWireContextFormat = (value: unknown): value is 'rgba16f' | 'rgba32f' =>
  value === 'rgba16f' || value === 'rgba32f';

function isWireWaterInfoZoneAsset(value: unknown): value is WaterZoneSnapshot['asset'] {
  if (
    !isWaterInfoWireRecord(value) ||
    value.kind !== 'water-zone' ||
    !isWaterInfoWireRecord(value.extentM) ||
    !isWaterInfoWireRecord(value.waterInfo)
  )
    return false;
  const { extentM: extent, waterInfo } = value;
  const resolution = waterInfo.resolution;
  if (!isWaterInfoWireRecord(resolution)) return false;
  return (
    isPositiveWireNumber(extent.spanXM) &&
    isPositiveWireNumber(extent.spanZM) &&
    isPositiveWireInteger(resolution.widthPx) &&
    isPositiveWireInteger(resolution.heightPx) &&
    isWireContextFormat(waterInfo.format) &&
    isNonNegativeWireNumber(waterInfo.blurRadius) &&
    typeof waterInfo.localTessellation === 'boolean'
  );
}

function isWireWaterZoneSnapshot(value: unknown): value is WaterZoneSnapshot {
  return (
    isWaterInfoWireRecord(value) &&
    isNonEmptyWireString(value.guid) &&
    isWaterInfoWireGeneration(value.generation) &&
    isWireFiniteArray(value.worldMatrixM, 16) &&
    isWireWaterInfoZoneAsset(value.asset)
  );
}

function isWireWaterInfoContext(value: unknown): value is WaterInfoPublicationContext {
  return (
    isWaterInfoWireRecord(value) &&
    isNonEmptyWireString(value.zoneGuid) &&
    typeof value.viewId === 'string' &&
    isWireFiniteArray(value.centerXZ, 2) &&
    isWireFiniteArray(value.extentXZ, 2) &&
    value.extentXZ.every((entry) => entry > 0) &&
    isFiniteWireNumber(value.waterYMinM) &&
    isFiniteWireNumber(value.waterYMaxM) &&
    value.waterYMaxM >= value.waterYMinM &&
    isFiniteWireNumber(value.groundYMinM) &&
    isPositiveWireNumber(value.maxVelocityMPerSec) &&
    isWireContextFormat(value.format) &&
    isPositiveWireInteger(value.widthPx) &&
    isPositiveWireInteger(value.heightPx) &&
    isNonNegativeWireNumber(value.blurRadius) &&
    isWaterInfoWireGeneration(value.zoneGeneration) &&
    isNonEmptyWireString(value.sourceDigest)
  );
}

function isWirePublicationCapture(
  value: unknown,
  viewIdentity: string,
): value is WaterInfoPublicationInputView['captures'][number] {
  if (
    !isWaterInfoWireRecord(value) ||
    !isNonNegativeWireInteger(value.worldId) ||
    !isNonEmptyWireString(value.worldIdentity) ||
    !isNonEmptyWireString(value.zoneGuid) ||
    !isWireWaterZoneSnapshot(value.zone) ||
    !isWireWaterInfoContext(value.context) ||
    !isFiniteWireNumber(value.captureZM)
  )
    return false;
  const waterVertices = value.waterVertices;
  const groundVertices = value.groundVertices;
  const dilationVertices = value.dilationVertices;
  if (
    !(waterVertices instanceof Float32Array) ||
    !(groundVertices instanceof Float32Array) ||
    !(dilationVertices instanceof Float32Array)
  )
    return false;
  if (!isWireWaterDraws(value.waterDraws, waterVertices.length / 6)) return false;
  if (value.groundGeneration !== undefined && !isWaterInfoWireGeneration(value.groundGeneration))
    return false;
  return (
    matchesWaterInfoCaptureContext(
      value.zoneGuid,
      value.worldIdentity,
      value.zone,
      value.context,
      viewIdentity,
    ) &&
    validWaterInfoVertices(waterVertices) &&
    validWaterInfoVertices(groundVertices) &&
    validWaterInfoVertices(dilationVertices)
  );
}

function validWaterInfoVertices(vertices: Float32Array): boolean {
  return vertices.length % 6 === 0 && finiteWireElements(vertices);
}

function matchesWaterInfoCaptureContext(
  zoneGuid: string,
  worldIdentity: string,
  zone: WaterZoneSnapshot,
  context: WaterInfoPublicationContext,
  viewIdentity: string,
): boolean {
  const waterInfo = zone.asset.waterInfo;
  const expectedFormat = waterInfo.format === 'rgba32f' ? 'rgba32f' : 'rgba16f';
  return (
    zoneGuid === zone.guid &&
    context.zoneGuid === JSON.stringify([worldIdentity, zoneGuid]) &&
    context.viewId === (waterInfo.localTessellation ? viewIdentity : 'shared') &&
    context.zoneGeneration === zone.generation &&
    context.format === expectedFormat &&
    context.widthPx === waterInfo.resolution.widthPx &&
    context.heightPx === waterInfo.resolution.heightPx
  );
}

export function isWireWaterDraws(
  value: unknown,
  vertexCount: number,
): value is readonly WaterInfoWaterDraw[] | undefined {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  let nextVertex = 0;
  const bodies = new Set<string>();
  for (const draw of value) {
    if (
      !isWaterInfoWireRecord(draw) ||
      !isNonEmptyWireString(draw.bodyGuid) ||
      !isWaterInfoWireGeneration(draw.bodyGeneration) ||
      bodies.has(draw.bodyGuid) ||
      draw.firstVertex !== nextVertex ||
      !isNonNegativeWireInteger(draw.vertexCount) ||
      draw.vertexCount % 3 !== 0
    )
      return false;
    bodies.add(draw.bodyGuid);
    nextVertex += draw.vertexCount;
    const material = draw.material;
    if (
      material !== undefined &&
      (!isWaterInfoWireRecord(material) ||
        !isNonNegativeWireInteger(material.handle) ||
        material.handle === 0 ||
        !isNonNegativeWireInteger(material.revision) ||
        !isNonEmptyWireString(material.shader) ||
        (material.bindings !== 'group-0' && material.bindings !== 'render-material') ||
        !isWaterInfoWireRecord(material.renderState))
    )
      return false;
  }
  return nextVertex === vertexCount;
}

function isWirePublicationHeightSource(
  value: unknown,
): value is WaterInfoPublicationWaveBody['heightSource'] {
  if (!isWaterInfoWireRecord(value)) return false;
  return (
    (value.kind === 'fixed' || value.kind === 'water-info' || value.kind === 'baked') &&
    isFiniteWireNumber(value.fixedHeightM) &&
    isFiniteWireNumber(value.fixedDepthM) &&
    value.fixedDepthM >= 0 &&
    isWireFiniteArray(value.fixedVelocityXZ, 2)
  );
}

function isWireCookedWave(value: unknown): boolean {
  if (!isWaterInfoWireRecord(value) || !isWireFiniteArray(value.directionXZ, 2)) return false;
  const directionXZ = value.directionXZ;
  const values = [
    value.amplitudeM,
    value.wavelengthM,
    value.steepness,
    value.kPerM,
    value.omegaPerSec,
    value.gpuQ,
    value.cpuQM,
    value.maxHeightM,
  ];
  return (
    values.every((entry) => isFiniteWireNumber(entry)) &&
    Math.hypot(...directionXZ) > 0 &&
    (value.amplitudeM as number) >= 0 &&
    (value.wavelengthM as number) > 0 &&
    (value.maxHeightM as number) >= 0
  );
}

function isWireBakedGrid(value: unknown): boolean {
  if (
    !isWaterInfoWireRecord(value) ||
    !isWireFiniteArray(value.originXZ, 2) ||
    !isWireFiniteArray(value.spacingXZ, 2) ||
    !(value.samples instanceof Float32Array)
  )
    return false;
  const spacingXZ = value.spacingXZ;
  const samples = value.samples;
  const width = value.width;
  const height = value.height;
  return (
    isFiniteWireNumber(value.originY) &&
    spacingXZ.every((entry) => entry > 0) &&
    isNonNegativeWireInteger(width) &&
    width > 0 &&
    isNonNegativeWireInteger(height) &&
    height > 0 &&
    width * height * 4 === samples.length &&
    finiteWireElements(samples)
  );
}

function isWirePublicationWaveBody(value: unknown): value is WaterInfoPublicationWaveBody {
  if (
    !isWaterInfoWireRecord(value) ||
    !isNonNegativeWireInteger(value.worldId) ||
    !isNonEmptyWireString(value.worldIdentity) ||
    !isNonEmptyWireString(value.bodyGuid) ||
    (value.waveSetGuid !== undefined && !isNonEmptyWireString(value.waveSetGuid)) ||
    !isWaterInfoWireGeneration(value.bodyGeneration) ||
    !isWaterInfoWireGeneration(value.zoneGeneration) ||
    !isWaterInfoWireRecord(value.waveSet) ||
    !isWirePublicationHeightSource(value.heightSource) ||
    !hasFiniteWaterWaveFrame(value) ||
    typeof value.supportsWaves !== 'boolean'
  )
    return false;
  if (!validWaveDynamicBounds(value.dynamicBoundsCenterExtentXZ)) return false;
  if (!isWireWaveSet(value.waveSet)) return false;
  if (value.supportsWaves && !value.waveSetGuid) return false;
  if (value.heightSource.kind === 'baked' && value.bakedGrid === undefined) return false;
  return value.bakedGrid === undefined || isWireBakedGrid(value.bakedGrid);
}

function validWaveDynamicBounds(bounds: unknown): boolean {
  return (
    bounds === undefined ||
    (isWireFiniteArray(bounds, 4) &&
      bounds.every((entry) => Number.isFinite(Math.fround(entry))) &&
      Math.fround(bounds[2] ?? 0) > 0 &&
      Math.fround(bounds[3] ?? 0) > 0)
  );
}

function isWireWaveSet(waveSet: WaterInfoWireRecord): boolean {
  if (
    typeof waveSet.inputDigest !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(waveSet.inputDigest) ||
    !Array.isArray(waveSet.waves) ||
    !isFiniteWireNumber(waveSet.depthMaskM) ||
    waveSet.depthMaskM < 0 ||
    !isFiniteWireNumber(waveSet.maxWaveHeightM) ||
    waveSet.maxWaveHeightM < 0 ||
    (waveSet.timeSource !== 'fixed-step' && waveSet.timeSource !== 'scene-clock')
  )
    return false;
  for (const wave of waveSet.waves) if (!isWireCookedWave(wave)) return false;
  return true;
}

function hasFiniteWaterWaveFrame(value: WaterInfoWireRecord): boolean {
  return !(
    !isFiniteWireNumber(value.timeSeconds) ||
    !isFiniteWireNumber(value.previousTimeSeconds) ||
    !isFiniteWireNumber(value.baseHeightM) ||
    !isWireFiniteArray(value.tileOriginWorldXZ, 2) ||
    !isFiniteWireNumber(value.tileLengthM) ||
    value.tileLengthM <= 0
  );
}

function isWireWaterInfoSourceAvailability(value: unknown): value is WaterInfoSourceAvailability {
  if (
    !isWaterInfoWireRecord(value) ||
    !isNonEmptyWireString(value.bodyGuid) ||
    !isWaterInfoWireGeneration(value.bodyGeneration) ||
    !isNonEmptyWireString(value.field) ||
    (value.guid !== undefined && !isNonEmptyWireString(value.guid))
  )
    return false;
  switch (value.kind) {
    case 'pending':
      return isNonEmptyWireString(value.guid);
    case 'missing':
      return true;
    case 'incompatible':
      return value.actualKind === undefined || isNonEmptyWireString(value.actualKind);
    case 'failed':
      return (
        isWaterInfoWireRecord(value.failure) &&
        isNonEmptyWireString(value.failure.code) &&
        isNonEmptyWireString(value.failure.expected) &&
        isNonEmptyWireString(value.failure.hint)
      );
    default:
      return false;
  }
}

function isWireBodyInput(
  value: unknown,
  captures: ReadonlyMap<string, WaterInfoPublicationInputView['captures'][number]>,
): value is WaterInfoPublicationInputView['bodies'][number] {
  if (
    !isWaterInfoWireRecord(value) ||
    !isNonEmptyWireString(value.ownerKey) ||
    !isNonNegativeWireInteger(value.worldId) ||
    !isNonEmptyWireString(value.worldIdentity) ||
    !isNonEmptyWireString(value.bodyGuid) ||
    !isWaterInfoWireGeneration(value.bodyGeneration) ||
    !isNonNegativeWireInteger(value.outputGeneration) ||
    !isWaterInfoWireGeneration(value.zoneGeneration) ||
    !isWirePublicationWaveBody(value.waveBody)
  )
    return false;
  if (!matchesWaterInfoBodyIdentity(value, value.waveBody)) return false;
  if (value.kind === 'independent')
    return (
      value.zoneGuid === undefined &&
      value.targetFormat === undefined &&
      (value.waterInfoAvailability === undefined ||
        isWireWaterInfoSourceAvailability(value.waterInfoAvailability)) &&
      value.waveBody.heightSource.kind !== 'water-info'
    );
  if (
    value.kind !== 'water-info' ||
    value.waterInfoAvailability !== undefined ||
    !isNonEmptyWireString(value.zoneGuid) ||
    !isWireWaterInfoFormat(value.targetFormat)
  )
    return false;
  const capture = captures.get(
    JSON.stringify([value.worldIdentity, value.zoneGuid, value.zoneGeneration]),
  );
  return matchesWaterInfoBodyCapture(value, value.waveBody, capture);
}

function matchesWaterInfoBodyCapture(
  value: WaterInfoWireRecord,
  waveBody: WaterInfoPublicationWaveBody,
  capture: WaterInfoPublicationInputView['captures'][number] | undefined,
): boolean {
  const bounds = waveBody.dynamicBoundsCenterExtentXZ;
  return (
    capture !== undefined &&
    capture.worldId === value.worldId &&
    targetFormatForContext(capture.context.format) === value.targetFormat &&
    bounds !== undefined &&
    capture.context.centerXZ[0] === bounds[0] &&
    capture.context.centerXZ[1] === bounds[1] &&
    capture.context.extentXZ[0] === bounds[2] &&
    capture.context.extentXZ[1] === bounds[3]
  );
}

function matchesWaterInfoBodyIdentity(
  value: WaterInfoWireRecord,
  waveBody: WaterInfoPublicationWaveBody,
): boolean {
  const expectedOwnerKey = waterBodyOwnerKey(
    waveBody.worldIdentity,
    waveBody.bodyGuid,
    waveBody.bodyGeneration,
    waveBody.zoneGeneration,
  );
  return (
    value.ownerKey === expectedOwnerKey &&
    waveBody.worldId === value.worldId &&
    waveBody.worldIdentity === value.worldIdentity &&
    waveBody.bodyGuid === value.bodyGuid &&
    waveBody.bodyGeneration === value.bodyGeneration &&
    waveBody.zoneGeneration === value.zoneGeneration
  );
}

function isWireMeshOwner(
  value: unknown,
): value is WaterInfoPublicationInputView['meshOwners'][number]['owner'] {
  return (
    isWaterInfoWireRecord(value) &&
    isNonEmptyWireString(value.bodyGuid) &&
    isWaterInfoWireGeneration(value.bodyGeneration) &&
    isNonEmptyWireString(value.zoneGuid) &&
    isWaterInfoWireGeneration(value.zoneGeneration) &&
    isWireWaterInfoFormat(value.waterInfoFormat)
  );
}

function isWireGenerationRecord(
  value: unknown,
  waterGeneration = false,
): value is Readonly<Record<string, number>> {
  if (!isWaterInfoWireRecord(value)) return false;
  return Object.values(value).every((generation) =>
    waterGeneration ? isWaterInfoWireGeneration(generation) : isNonNegativeWireInteger(generation),
  );
}

function isWireMeshOwnerInput(
  value: unknown,
): value is WaterInfoPublicationInputView['meshOwners'][number] {
  return (
    isWaterInfoWireRecord(value) &&
    isNonNegativeWireInteger(value.worldId) &&
    isNonEmptyWireString(value.worldIdentity) &&
    isFiniteWireNumber(value.timeSeconds) &&
    value.timeSeconds >= 0 &&
    isWireMeshOwner(value.owner)
  );
}

function isWireMeshCandidateInput(
  value: unknown,
  viewIdentity: string,
): value is WaterInfoPublicationInputView['meshCandidates'][number] {
  if (
    !isWaterInfoWireRecord(value) ||
    !isNonNegativeWireInteger(value.worldId) ||
    !isNonEmptyWireString(value.worldIdentity) ||
    !isNonEmptyWireString(value.zoneGuid) ||
    !isWaterInfoWireGeneration(value.zoneGeneration) ||
    !isWireWaterInfoFormat(value.waterInfoFormat) ||
    value.viewIdentity !== viewIdentity ||
    !isNonNegativeWireInteger(value.publicationGeneration) ||
    !isWireGenerationRecord(value.sourceGenerations, true) ||
    !isWireGenerationRecord(value.waterMeshOutputGenerations) ||
    !Array.isArray(value.owners)
  )
    return false;
  const sourceGenerations = value.sourceGenerations as Readonly<Record<string, number>>;
  for (const owner of value.owners) {
    if (
      !isWaterInfoWireRecord(owner) ||
      !isNonEmptyWireString(owner.bodyGuid) ||
      !isWaterInfoWireGeneration(owner.bodyGeneration) ||
      sourceGenerations[owner.bodyGuid] !== owner.bodyGeneration
    )
      return false;
  }
  return true;
}

export function isWaterInfoPublicationInput(value: unknown): value is WaterInfoPublicationInput {
  try {
    if (
      !isWaterInfoWireRecord(value) ||
      value.kind !== 'forgeax-water-info-input' ||
      value.version !== 6 ||
      !isNonEmptyWireString(value.sourceSession) ||
      !isNonNegativeWireInteger(value.sourceFrameGeneration) ||
      !Array.isArray(value.views)
    )
      return false;
    const viewIdentities = new Set<string>();
    for (const view of value.views) {
      if (
        !isWaterInfoWireRecord(view) ||
        !isNonEmptyWireString(view.viewIdentity) ||
        viewIdentities.has(view.viewIdentity) ||
        view.sourceFrameGeneration !== value.sourceFrameGeneration ||
        !Array.isArray(view.captures) ||
        !Array.isArray(view.bodies) ||
        !Array.isArray(view.meshOwners) ||
        !Array.isArray(view.meshCandidates) ||
        !Array.isArray(view.gpuMeshes)
      )
        return false;
      viewIdentities.add(view.viewIdentity);
      if (
        !validWaterInfoViewBodies(view.viewIdentity, view.captures, view.bodies) ||
        !validWaterInfoViewMeshes(
          view.viewIdentity,
          view.meshOwners,
          view.meshCandidates,
          view.gpuMeshes,
        )
      )
        return false;
    }
    return true;
  } catch {
    return false;
  }
}

function validWaterInfoViewBodies(
  viewIdentity: string,
  wireCaptures: unknown[],
  bodies: unknown[],
): boolean {
  const captures = new Map<string, WaterInfoPublicationInputView['captures'][number]>();
  for (const capture of wireCaptures) {
    if (!isWirePublicationCapture(capture, viewIdentity)) return false;
    const key = JSON.stringify([capture.worldIdentity, capture.zoneGuid, capture.zone.generation]);
    if (captures.has(key)) return false;
    captures.set(key, capture);
  }
  const bodyKeys = new Set<string>();
  let requiredBodies: Set<string> | undefined;
  for (const body of bodies) {
    if (!isWireBodyInput(body, captures) || bodyKeys.has(body.ownerKey)) return false;
    bodyKeys.add(body.ownerKey);
    if (body.kind !== 'independent' || body.waterInfoAvailability === undefined) continue;
    const blocker = body.waterInfoAvailability;
    if (blocker.bodyGuid === body.bodyGuid && blocker.bodyGeneration === body.bodyGeneration)
      continue;
    requiredBodies ??= new Set();
    requiredBodies.add(
      JSON.stringify([body.worldIdentity, blocker.bodyGuid, blocker.bodyGeneration]),
    );
  }
  if (requiredBodies !== undefined && !allWaterBlockersPresent(requiredBodies, bodies))
    return false;
  for (const capture of captures.values())
    for (const draw of capture.waterDraws ?? [])
      if (
        !bodyKeys.has(
          waterBodyOwnerKey(
            capture.worldIdentity,
            draw.bodyGuid,
            draw.bodyGeneration,
            capture.zone.generation,
          ),
        )
      )
        return false;
  return true;
}

/** A participant can block several independently published bodies in its world. */
function allWaterBlockersPresent(required: Set<string>, bodies: unknown[]): boolean {
  for (const body of bodies) {
    if (!isWaterInfoWireRecord(body)) return false;
    required.delete(JSON.stringify([body.worldIdentity, body.bodyGuid, body.bodyGeneration]));
    if (required.size === 0) return true;
  }
  return false;
}

function validWaterInfoViewMeshes(
  viewIdentity: string,
  meshOwners: unknown[],
  meshCandidates: unknown[],
  gpuMeshes: unknown[],
): boolean {
  const ownerZones = new Map<string, string>();
  for (const entry of meshOwners) {
    if (!isWireMeshOwnerInput(entry)) return false;
    const owner = entry.owner;
    const key = waterBodyOwnerKey(
      entry.worldIdentity,
      owner.bodyGuid,
      owner.bodyGeneration,
      owner.zoneGeneration,
    );
    if (ownerZones.has(key)) return false;
    ownerZones.set(key, owner.zoneGuid);
  }
  for (const candidate of meshCandidates)
    if (!isWireMeshCandidateInput(candidate, viewIdentity)) return false;
  const gpuKeys = new Set<string>();
  for (const source of gpuMeshes) {
    if (!isWireGpuMeshSource(source, viewIdentity) || gpuKeys.has(source.key)) return false;
    gpuKeys.add(source.key);
    for (const body of source.bodies) {
      const key = waterBodyOwnerKey(
        source.worldIdentity,
        body.guid,
        body.generation,
        source.zone.generation,
      );
      if (ownerZones.get(key) !== source.zone.guid) return false;
    }
  }
  return true;
}

function isWireGpuMeshSource(
  value: unknown,
  viewIdentity: string,
): value is WaterInfoPublicationInputView['gpuMeshes'][number] {
  if (
    !isWaterInfoWireRecord(value) ||
    !isNonEmptyWireString(value.key) ||
    !isNonEmptyWireString(value.worldIdentity) ||
    value.viewIdentity !== viewIdentity ||
    !isWireWaterZoneSnapshot(value.zone) ||
    value.zone.asset.gpuMesh === undefined ||
    !validateWaterAsset(value.zone.asset).ok ||
    !isWireFiniteArray(value.originXZ, 2) ||
    !isWireFiniteArray(value.extentXZ, 2) ||
    !value.extentXZ.every((extent) => extent > 0) ||
    !validGpuMeshVerticalBounds(value) ||
    !Array.isArray(value.bodies) ||
    value.bodies.length === 0 ||
    value.bodies.length > 127 ||
    !Array.isArray(value.materials) ||
    value.materials.length === 0 ||
    !value.materials.every(isNonEmptyWireString)
  )
    return false;
  if (!isWireGpuMeshDimensions(value, value.zone) || !isWireGpuMeshMipTable(value)) return false;
  const guids = new Set<string>();
  const materialCount = value.materials.length;
  return value.bodies.every((body: unknown, index: number) => {
    if (
      !isWaterInfoWireRecord(body) ||
      !isNonEmptyWireString(body.guid) ||
      guids.has(body.guid) ||
      !isWaterInfoWireGeneration(body.generation) ||
      body.rasterIndex !== index + 1 ||
      !['river', 'lake', 'ocean', 'custom'].includes(String(body.type)) ||
      !(body.vertices instanceof Float32Array) ||
      body.vertices.length === 0 ||
      body.vertices.length % 9 !== 0 ||
      !finiteWireElements(body.vertices) ||
      !isNonNegativeWireInteger(body.prioritySlot) ||
      body.prioritySlot > 7 ||
      !isNonNegativeWireInteger(body.materialBucket) ||
      !isNonNegativeWireInteger(body.flatFarBoundaryMask) ||
      body.flatFarBoundaryMask > 15 ||
      body.materialBucket >= materialCount
    )
      return false;
    if (!validGpuMeshWaveDependency(body)) return false;
    if (!validGpuMeshBodyFields(body, materialCount)) return false;
    guids.add(body.guid);
    return true;
  });
}

function validGpuMeshWaveDependency(body: WaterInfoWireRecord): boolean {
  if (
    !isWaterInfoWireRecord(body.waveDependency) ||
    !(body.waveDependency.kind === 'ready'
      ? !('guid' in body.waveDependency)
      : body.waveDependency.kind === 'pending' &&
        body.type !== 'river' &&
        isNonEmptyWireString(body.waveDependency.guid))
  )
    return false;
  return true;
}

function validGpuMeshVerticalBounds(value: WaterInfoWireRecord): boolean {
  return !(
    !isFiniteWireNumber(value.yMin) ||
    !isFiniteWireNumber(value.yMax) ||
    value.yMax <= value.yMin
  );
}

function validGpuMeshBodyFields(body: WaterInfoWireRecord, materialCount: number): boolean {
  for (const name of ['yMin', 'yMax', 'surfaceY', 'maxWaveHeightM'])
    if (typeof body[name] !== 'number' || !Number.isFinite(body[name])) return false;
  if ((body.yMin as number) > (body.yMax as number) || (body.maxWaveHeightM as number) < 0)
    return false;
  for (const name of ['lakeTransitionBucket', 'oceanTransitionBucket'])
    if (
      typeof body[name] !== 'number' ||
      !Number.isInteger(body[name]) ||
      (body[name] as number) < -1 ||
      (body[name] as number) >= materialCount
    )
      return false;
  return true;
}

function isWireGpuMeshDimensions(value: WaterInfoWireRecord, zone: WaterZoneSnapshot): boolean {
  for (const name of [
    'width',
    'height',
    'nodeCount',
    'tileCapacity',
    'quadsPerDraw',
    'quadsLod0',
    'densityCount',
  ])
    if (
      !isNonNegativeWireInteger(value[name]) ||
      value[name] === 0 ||
      (value[name] as number) > 0xffffffff
    )
      return false;
  if (
    ![value.width, value.height].every((dimension) =>
      Number.isInteger(Math.log2(dimension as number)),
    )
  )
    return false;
  if (
    ![2, 4, 8].includes(value.quadsPerDraw as number) ||
    value.quadsLod0 !== Math.max(2, 2 ** zone.asset.tessellationFactor) ||
    value.tileCapacity !==
      (value.width as number) *
        (value.height as number) *
        ((value.quadsLod0 as number) / (value.quadsPerDraw as number)) ** 2
  )
    return false;
  return true;
}

function isWireGpuMeshMipTable(value: WaterInfoWireRecord): boolean {
  if (
    !Array.isArray(value.mipOffsets) ||
    !Array.isArray(value.mipWidths) ||
    !Array.isArray(value.mipHeights) ||
    value.mipOffsets.length !==
      Math.log2(Math.max(value.width as number, value.height as number)) + 1 ||
    value.mipWidths.length !== value.mipOffsets.length ||
    value.mipHeights.length !== value.mipOffsets.length
  )
    return false;
  let offset = 0,
    width = value.width as number,
    height = value.height as number;
  for (let mip = 0; mip < value.mipOffsets.length; mip++) {
    if (
      value.mipOffsets[mip] !== offset ||
      value.mipWidths[mip] !== width ||
      value.mipHeights[mip] !== height
    )
      return false;
    offset += width * height;
    width = Math.max(1, width / 2);
    height = Math.max(1, height / 2);
  }
  if (offset !== value.nodeCount || width !== 1 || height !== 1) return false;
  return true;
}

export function isWaterInfoSourceFeedback(value: unknown): value is WaterInfoSourceFeedback {
  if (
    !isWaterInfoWireRecord(value) ||
    value.kind !== 'forgeax-water-info-submitted' ||
    typeof value.sourceSession !== 'string' ||
    !Number.isSafeInteger(value.sourceFrameGeneration) ||
    !Array.isArray(value.views)
  )
    return false;
  const viewIdentities = new Set<string>();
  for (const view of value.views) {
    if (
      !isWaterInfoWireRecord(view) ||
      typeof view.viewIdentity !== 'string' ||
      viewIdentities.has(view.viewIdentity) ||
      !isNonNegativeWireInteger(view.receiverFrameGeneration) ||
      !isNonNegativeWireInteger(view.deviceGeneration) ||
      !Array.isArray(view.targets) ||
      !Array.isArray(view.bodies) ||
      !Array.isArray(view.meshCandidates) ||
      !validWaterInfoFeedbackRows(view as WaterInfoSourceFeedback['views'][number])
    )
      return false;
    viewIdentities.add(view.viewIdentity);
  }
  return true;
}

function validWaterInfoFeedbackRows(view: WaterInfoSourceFeedback['views'][number]): boolean {
  return (
    view.targets.every(
      (target: unknown) =>
        isWaterInfoWireRecord(target) &&
        isNonEmptyWireString(target.targetName) &&
        isWireWaterInfoFormat(target.targetFormat) &&
        typeof target.sourceDigest === 'string' &&
        typeof target.write === 'boolean',
    ) &&
    view.bodies.every(
      (body: unknown) =>
        isWaterInfoWireRecord(body) &&
        typeof body.ownerKey === 'string' &&
        isNonNegativeWireInteger(body.bodyGeneration) &&
        isNonNegativeWireInteger(body.outputGeneration) &&
        isNonNegativeWireInteger(body.zoneGeneration),
    ) &&
    view.meshCandidates.every(
      (candidate: unknown) =>
        isWaterInfoWireRecord(candidate) &&
        typeof candidate.worldIdentity === 'string' &&
        typeof candidate.zoneGuid === 'string' &&
        isNonNegativeWireInteger(candidate.zoneGeneration) &&
        isNonNegativeWireInteger(candidate.publicationGeneration),
    )
  );
}

export function featureFailure(expected: string, detail: unknown): RenderError {
  return new RenderFeatureStageFailedError(
    WATER_INFO_FEATURE_IDENTITY,
    -1,
    'extract',
    'next-frame',
    { expected, detail },
  );
}
