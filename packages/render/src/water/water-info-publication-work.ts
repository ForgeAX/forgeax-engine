import type { BindGroupLayoutEntry, TerrainAsset } from '@forgeax/engine-types';
import { err, type MaterialRenderState, ok, type Result } from '@forgeax/engine-types';
import {
  buildWaterWaveUploadPlan,
  snapshotWaterBakedQueryGrid,
  snapshotWaterBakedQueryLineage,
  validateWaterAsset,
  WATER_BODY_DATA_STRIDE_BYTES,
  type WaterDependencyLoadFailure,
  type WaterInfoContext,
  type WaterInfoSliceAllocator,
  type WaterSystem,
  type WaterWaveUploadBody,
  type WaterWaveUploadPlan,
  type WaterZoneSnapshot,
  waterBodyOwnerKey,
} from '@forgeax/engine-water';
import { requireWaterValue, type WaterDependencyMeshView } from '@forgeax/engine-water/internal';
import { type RenderError, RenderFeatureStageFailedError } from '../errors/render';
import type {
  RenderFeaturePlanContext,
  RenderFeatureResourceDeclaration,
  RenderFeatureWork,
} from '../features/plan';
import type { RenderFeatureGraphResourceState } from '../features/types';
import {
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_STORAGE_BINDING,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import type { WaterGpuMeshZone } from './gpu-mesh-source';

export const WATER_INFO_FEATURE_IDENTITY = 'water-info-producer';
export const MAX_WATER_INFO_SLICES = 256;
export const MAX_VELOCITY_M_PER_SEC = 10.24;
export const UNDERGROUND_DILATION_OFFSET_M = 0.64;
const WORKGROUP = 8;

const WATER_INFO_MERGE_WGSL = /* wgsl */ `
struct Zone { values: array<vec4<u32>, 4> };
@group(0) @binding(0) var waterSource: texture_2d<f32>;
@group(0) @binding(1) var groundSource: texture_2d<f32>;
@group(0) @binding(2) var dilationSource: texture_2d<f32>;
@group(0) @binding(3) var<storage, read> zones: array<Zone>;
@group(0) @binding(4) var output: texture_storage_2d<OUTPUT_FORMAT, write>;
fn normalizeRange(value: f32, minimum: f32, maximum: f32) -> f32 {
  return select(clamp((value - minimum) / max(maximum - minimum, 1e-6), 0.0, 1.0), 1.0, abs(maximum - minimum) <= 1e-6);
}
@compute @workgroup_size(8, 8, 1)
fn merge(@builtin(global_invocation_id) id: vec3<u32>) {
  let size = textureDimensions(output);
  if (id.x >= size.x || id.y >= size.y) { return; }
  let zone = zones[0]; let resolution = zone.values[0].xy;
  if (id.x >= resolution.x || id.y >= resolution.y) { return; }
  let ranges = bitcast<vec4<f32>>(zone.values[2]); let geometry = zone.values[3];
  let pixel = vec2<i32>(id.xy);
  let water = textureLoad(waterSource, pixel, 0);
  let groundDepth = textureLoad(groundSource, pixel, 0).r;
  let dilationDepth = textureLoad(dilationSource, pixel, 0).r;
  let captureZ = ranges.w;
  let groundY = select(ranges.z, max(captureZ - groundDepth, ranges.z), groundDepth > 0.0);
  let waterY = captureZ - water.b; let dilationY = captureZ - dilationDepth;
  let hasDilation = dilationY >= ranges.x && dilationY <= ranges.y;
  let hasWater = water.b > 0.0 && waterY >= ranges.x && waterY <= ranges.y && !(hasDilation && waterY + 1.28 < groundY);
  let groundNormalized = normalizeRange(groundY, ranges.z, ranges.y);
  if (hasWater) {
    let waterNormalized = normalizeRange(waterY, ranges.x, ranges.y);
    let maxVelocity = max(bitcast<f32>(geometry.w), 1e-6);
    let velocity = clamp(vec2<f32>(0.5) + water.rg / (2.0 * maxVelocity), vec2<f32>(0.0), vec2<f32>(1.0));
    textureStore(output, vec2<i32>(id.xy), vec4<f32>(velocity, waterNormalized, groundNormalized));
  } else if (hasDilation) {
    let mergedDilationY = select(dilationY, groundY - max(bitcast<f32>(geometry.z), 0.0), dilationY > groundY);
    textureStore(output, vec2<i32>(id.xy), vec4<f32>(0.0, 0.0, normalizeRange(mergedDilationY, ranges.x, ranges.y), groundNormalized));
  } else { textureStore(output, vec2<i32>(id.xy), vec4<f32>(0.0, 0.0, 0.0, groundNormalized)); }
}`;

const WATER_INFO_BLUR_WGSL = /* wgsl */ `
struct Zone { values: array<vec4<u32>, 4> };
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<storage, read> zones: array<Zone>;
@group(0) @binding(2) var output: texture_storage_2d<OUTPUT_FORMAT, write>;
@compute @workgroup_size(8, 8, 1)
fn blur(@builtin(global_invocation_id) id: vec3<u32>) {
  let size = textureDimensions(output);
  if (id.x >= size.x || id.y >= size.y) { return; }
  let zone = zones[0]; let resolution = zone.values[0].xy;
  if (id.x >= resolution.x || id.y >= resolution.y) { return; }
  let ranges = bitcast<vec4<f32>>(zone.values[2]); let radius = min(zone.values[0].z, 16u);
  let center = textureLoad(source, vec2<i32>(id.xy), 0);
  var sum = vec2<f32>(0.0); var count = 0.0;
  for (var y = -i32(radius); y <= i32(radius); y += 1) {
    for (var x = -i32(radius); x <= i32(radius); x += 1) {
      let q = clamp(vec2<i32>(id.xy) + vec2<i32>(x, y), vec2<i32>(0), vec2<i32>(resolution) - vec2<i32>(1));
      let sample = textureLoad(source, q, 0);
      let groundY = sample.a * (ranges.y - ranges.z) + ranges.z;
      let waterY = sample.b * (ranges.y - ranges.x) + ranges.x;
      if (waterY > groundY) { sum += sample.rg; count += 1.0; }
    }
  }
  textureStore(output, vec2<i32>(id.xy), vec4<f32>(select(center.rg, sum / max(count, 1.0), count > 0.0), center.ba));
}`;

const WATER_INFO_FINALIZE_WGSL = /* wgsl */ `
struct Zone { values: array<vec4<u32>, 4> };
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var<storage, read> zones: array<Zone>;
@group(0) @binding(2) var output: texture_storage_2d_array<OUTPUT_FORMAT, write>;
@compute @workgroup_size(8, 8, 1)
fn finalize(@builtin(global_invocation_id) id: vec3<u32>) {
  let size = textureDimensions(output);
  if (id.x >= size.x || id.y >= size.y) { return; }
  let resolution = zones[0].values[0].xy;
  if (id.x >= resolution.x || id.y >= resolution.y) { return; }
  textureStore(output, vec2<i32>(id.xy), i32(zones[0].values[0].w), textureLoad(source, vec2<i32>(id.xy), 0));
}`;

const WATER_INFO_CLEAR_WGSL = /* wgsl */ `
@group(0) @binding(0) var output: texture_storage_2d_array<OUTPUT_FORMAT, write>;
@compute @workgroup_size(8, 8, 1)
fn clear(@builtin(global_invocation_id) id: vec3<u32>) {
  let size = textureDimensions(output);
  if (id.x >= size.x || id.y >= size.y) { return; }
  textureStore(output, vec2<i32>(id.xy), i32(id.z), vec4<f32>(0.0));
}`;

export const waterInfoMergeWgsl = (format: 'rgba16float' | 'rgba32float'): string =>
  WATER_INFO_MERGE_WGSL.replace('OUTPUT_FORMAT', format);
export const waterInfoBlurWgsl = (format: 'rgba16float' | 'rgba32float'): string =>
  WATER_INFO_BLUR_WGSL.replace('OUTPUT_FORMAT', format);
export const waterInfoFinalizeWgsl = (format: 'rgba16float' | 'rgba32float'): string =>
  WATER_INFO_FINALIZE_WGSL.replace('OUTPUT_FORMAT', format);
export const waterInfoClearWgsl = (format: 'rgba16float' | 'rgba32float'): string =>
  WATER_INFO_CLEAR_WGSL.replace('OUTPUT_FORMAT', format);

export interface WaterInfoGpuZoneParams {
  readonly width: number;
  readonly height: number;
  readonly slice: number;
  readonly blurRadius: number;
  readonly centerXZ: readonly [number, number];
  readonly extentXZ: readonly [number, number];
  readonly waterYMinM: number;
  readonly waterYMaxM: number;
  readonly groundYMinM: number;
  readonly captureZM: number;
  readonly triangleOffset: number;
  readonly triangleCount: number;
  readonly undergroundDilationOffsetM: number;
  readonly maxVelocityMPerSec: number;
}

export function encodeWaterInfoGpuZoneParams(params: WaterInfoGpuZoneParams): Uint32Array {
  const bytes = new ArrayBuffer(64);
  const data = new DataView(bytes);
  for (const [value, offset] of [
    [params.width, 0],
    [params.height, 4],
    [params.blurRadius, 8],
    [params.slice, 12],
    [params.triangleOffset, 48],
    [params.triangleCount, 52],
  ] as const)
    data.setUint32(offset, value, true);
  for (const [value, offset] of [
    [params.centerXZ[0], 16],
    [params.centerXZ[1], 20],
    [params.extentXZ[0], 24],
    [params.extentXZ[1], 28],
    [params.waterYMinM, 32],
    [params.waterYMaxM, 36],
    [params.groundYMinM, 40],
    [params.captureZM, 44],
    [params.undergroundDilationOffsetM, 56],
    [params.maxVelocityMPerSec, 60],
  ] as const)
    data.setFloat32(offset, value, true);
  return new Uint32Array(bytes);
}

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

const WATER_INFO_RETAIN_WGSL = /* wgsl */ `
@group(0) @binding(0) var source: texture_2d_array<f32>;
@compute @workgroup_size(1, 1, 1)
fn retain(@builtin(global_invocation_id) id: vec3<u32>) {
  let value = textureLoad(source, vec2<i32>(0), 0, 0);
  if (id.x == 0xffffffffu) { _ = value; }
}
`;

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

export function waterInfoTargetBindingSnapshot(
  publication: WaterInfoBindingSnapshot,
  target: WaterInfoFramePublication['targets'][number],
  roster?: ReadonlyMap<string, WaterMeshProxyRef>,
  previousTimes?: ReadonlyMap<string, number>,
): Result<WaterInfoBindingSnapshot, RenderError> {
  const rows = new Map<string, WaterInfoDescriptorRow>();
  for (const [key, row] of publication.rows) {
    if (row.targetName === target.targetName) rows.set(key, row);
  }
  const waveBodies: WaterWaveUploadBody[] = [];
  for (const body of publication.waveBodies) {
    const key = waterBodyOwnerKey(
      body.worldIdentity,
      body.bodyGuid,
      body.bodyGeneration,
      body.zoneGeneration,
    );
    const row = rows.get(key);
    if (row === undefined) continue;
    const proxy = roster?.get(key);
    if (proxy === undefined) {
      waveBodies.push(body);
    } else {
      rows.set(key, Object.freeze({ ...row, worldId: proxy.worldId }));
      waveBodies.push(
        Object.freeze({
          ...body,
          worldId: proxy.worldId,
          timeSeconds: proxy.timeSeconds,
          previousTimeSeconds: previousTimes?.get(key) ?? body.timeSeconds,
        }),
      );
    }
  }
  const waveUploadPlan = buildWaterWaveUploadPlan(waveBodies);
  if (!waveUploadPlan.ok)
    return err(
      featureFailure('a complete per-target Water material cohort', {
        targetName: target.targetName,
        cause: waveUploadPlan.error,
      }),
    );
  return ok(
    Object.freeze({
      targets: Object.freeze([target]),
      rows,
      waveBodies: Object.freeze(waveBodies),
      waveUploadPlan: waveUploadPlan.value,
    }),
  );
}

/** Internal renderer route. A descriptor and every transition row share one target. */
export function waterInfoMaterialBindingSnapshots(
  publication: WaterInfoFramePublication,
): Result<readonly WaterInfoBindingSnapshot[], RenderError> {
  const snapshots: WaterInfoBindingSnapshot[] = [];
  const retainedNames = new Set<string>();
  for (const snapshot of publication.bindingSnapshots ?? []) {
    const target = snapshot.targets[0];
    if (
      target === undefined ||
      !publication.targets.some((row) => row.targetName === target.targetName)
    )
      continue;
    retainedNames.add(target.targetName);
    snapshots.push(snapshot);
  }
  for (const target of publication.targets) {
    if (retainedNames.has(target.targetName)) continue;
    const snapshot = waterInfoTargetBindingSnapshot(publication, target);
    if (!snapshot.ok) return snapshot;
    snapshots.push(snapshot.value);
  }
  const independent = publication.waveBodies.filter(
    // Fixed geometry can be read without the optional WaterInfo texture even
    // while another accepted draw retains a target row for this same Body.
    (body) =>
      body.heightSource.kind === 'fixed' ||
      !publication.rows.has(
        waterBodyOwnerKey(
          body.worldIdentity,
          body.bodyGuid,
          body.bodyGeneration,
          body.zoneGeneration,
        ),
      ),
  );
  if (independent.length > 0) {
    const waveUploadPlan = buildWaterWaveUploadPlan(independent);
    if (!waveUploadPlan.ok)
      return err(
        featureFailure('valid independent Water material inputs', { cause: waveUploadPlan.error }),
      );
    snapshots.push(
      Object.freeze({
        targets: Object.freeze([]),
        rows: new Map(),
        waveBodies: Object.freeze(independent),
        waveUploadPlan: waveUploadPlan.value,
      }),
    );
  }
  return ok(Object.freeze(snapshots));
}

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

export const WATER_INFO_RASTER_WATER_ID = 'forgeax::water-info-raster-water';

export const WATER_INFO_RASTER_GROUND_ID = 'forgeax::water-info-raster-ground';

export const WATER_INFO_RASTER_DILATION_ID = 'forgeax::water-info-raster-dilation';

export interface WaterInfoPublicationState {
  readonly pending: Map<string, WaterInfoFramePublication>;
  readonly submitted: Map<string, WaterInfoFramePublication>;
  readonly bodyTimes: Map<string, Map<string, number>>;
  readonly reservations: Map<string, ReadonlySet<string>>;
  readonly history: Map<string, WaterInfoTargetHistory>;
  readonly captureCache: Map<
    string,
    Readonly<{ key: string; capture: DirectWaterInfoZoneCapture }>
  >;
}

interface WaterInfoTargetHistory {
  readonly owner: object | undefined;
  readonly activeTargets: Map<'rgba16float' | 'rgba32float', WaterInfoPublicationTarget>;
  publication?: WaterInfoFramePublication;
}

export const publicationStates = new WeakMap<object, WaterInfoPublicationState>();

export const publicationKey = (view: string, frame: number, device: number) =>
  JSON.stringify([view, device, frame]);

export const targetFormatForContext = (
  format: WaterInfoContext['format'],
): 'rgba16float' | 'rgba32float' => (format === 'rgba32f' ? 'rgba32float' : 'rgba16float');

const targetNameForFormat = (format: 'rgba16float' | 'rgba32float', epoch: number, bank: 0 | 1) =>
  `water-info-array-${format}-epoch-${epoch}-bank-${bank}`;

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

export const historyKey = (view: string, device: number) => JSON.stringify([view, device]);

/** Internal renderer fast path. Callers must treat the returned publication as read-only. */
export function waterInfoFramePublicationForRenderer(
  feature: object,
  viewIdentity: string,
  frameGeneration: number,
  deviceGeneration: number,
): WaterInfoFramePublication | undefined {
  const state = publicationStates.get(feature);
  return (
    state?.pending.get(publicationKey(viewIdentity, frameGeneration, deviceGeneration)) ??
    state?.submitted.get(publicationKey(viewIdentity, frameGeneration, deviceGeneration)) ??
    state?.history.get(historyKey(viewIdentity, deviceGeneration))?.publication
  );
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

function cloneWaterWaveUploadPlan(plan: WaterWaveUploadPlan): WaterWaveUploadPlan {
  return Object.freeze({
    bodyData: Object.freeze(
      plan.bodyData.map((row) =>
        Object.freeze({
          ...row,
          tileOriginHighXZ: freezeTuple(row.tileOriginHighXZ),
          tileOriginLowXZ: freezeTuple(row.tileOriginLowXZ),
          ...(row.dynamicBoundsCenterExtentXZ === undefined
            ? {}
            : { dynamicBoundsCenterExtentXZ: freezeTuple(row.dynamicBoundsCenterExtentXZ) }),
          heightSource: freezeHeightSource(row.heightSource),
        }),
      ),
    ),
    waves: Object.freeze(plan.waves.map(freezeWave)),
    bodyBuffer: new Uint8Array(plan.bodyBuffer),
    waveBuffer: new Uint8Array(plan.waveBuffer),
    bodyIndices: new Map(plan.bodyIndices),
    bodyZoneGenerations: new Map(plan.bodyZoneGenerations),
    bakedDescriptorBuffer: new Uint8Array(plan.bakedDescriptorBuffer),
    bakedSamplesBuffer: new Uint8Array(plan.bakedSamplesBuffer),
    bakedSources: Object.freeze(
      plan.bakedSources.map((source) => {
        const lineage = snapshotWaterBakedQueryLineage(source.lineage);
        return Object.freeze({
          ...source,
          descriptorRange: freezeTuple(source.descriptorRange),
          sampleRange: freezeTuple(source.sampleRange),
          ...(lineage === undefined ? {} : { lineage }),
        });
      }),
    ),
  });
}

function cloneWaterInfoBindingSnapshot(
  snapshot: WaterInfoBindingSnapshot,
): WaterInfoBindingSnapshot {
  const rows = new Map<string, WaterInfoDescriptorRow>();
  for (const [key, row] of snapshot.rows) {
    rows.set(key, Object.freeze({ ...row, descriptor: new Uint8Array(row.descriptor) }));
  }
  return Object.freeze({
    targets: Object.freeze(snapshot.targets.map((target) => Object.freeze({ ...target }))),
    rows,
    waveBodies: Object.freeze(snapshot.waveBodies.map(cloneWaterWaveUploadBody)),
    waveUploadPlan: cloneWaterWaveUploadPlan(snapshot.waveUploadPlan),
  });
}

/** Public read returns a detached publication so callers cannot mutate retained frame state. */
export function waterInfoFramePublication(
  feature: object,
  viewIdentity: string,
  frameGeneration: number,
  deviceGeneration: number,
): WaterInfoFramePublication | undefined {
  const publication = waterInfoFramePublicationForRenderer(
    feature,
    viewIdentity,
    frameGeneration,
    deviceGeneration,
  );
  if (publication === undefined) return undefined;
  const waterInfoAvailability = new Map<string, WaterInfoSourceAvailability>();
  for (const [key, value] of publication.waterInfoAvailability) {
    waterInfoAvailability.set(key, structuredClone(value));
  }
  return Object.freeze({
    ...publication,
    ...cloneWaterInfoBindingSnapshot(publication),
    waterInfoAvailability,
    ...(publication.bindingSnapshots === undefined
      ? {}
      : {
          bindingSnapshots: Object.freeze(
            publication.bindingSnapshots.map(cloneWaterInfoBindingSnapshot),
          ),
        }),
  });
}

interface WaterInfoZoneCaptureBase {
  readonly worldId: number;
  readonly worldIdentity: string;
  readonly zoneGuid: string;
  readonly zone: WaterZoneSnapshot;
  readonly groundGeneration?: number;
  readonly context: WaterInfoContext;
  readonly reservation: NonNullable<ReturnType<WaterInfoSliceAllocator['reserve']>>;
  readonly waterVertices: Float32Array;
  readonly waterDraws?: readonly WaterInfoWaterDraw[];
  readonly groundVertices: Float32Array;
  readonly dilationVertices: Float32Array;
  readonly captureZM: number;
}

interface DirectWaterInfoZoneCapture extends WaterInfoZoneCaptureBase {
  readonly source: 'direct';
  readonly cacheIdentity: string;
  readonly cacheKey: string;
  readonly system: WaterSystem;
}

interface ReceivedWaterInfoZoneCapture extends WaterInfoZoneCaptureBase {
  readonly source: 'received';
}

export type WaterInfoZoneCapture = DirectWaterInfoZoneCapture | ReceivedWaterInfoZoneCapture;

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

export function observeWaterInfoTargetHistory(
  state: WaterInfoPublicationState,
  viewIdentity: string,
  deviceGeneration: number,
  graphResources: RenderFeatureGraphResourceState | undefined,
): WaterInfoTargetHistory {
  const key = historyKey(viewIdentity, deviceGeneration);
  const previous = state.history.get(key);
  if (
    previous !== undefined &&
    previous.owner === graphResources?.owner &&
    (previous.publication === undefined || graphResources?.retained === true)
  )
    return previous;
  const history: WaterInfoTargetHistory = {
    owner: graphResources?.owner,
    activeTargets: new Map(),
  };
  state.history.set(key, history);
  return history;
}

function sameWaterInfoSlices(
  captures: readonly WaterInfoZoneCapture[],
  rows: ReadonlyMap<string, WaterInfoDescriptorRow>,
  targetName: string,
): boolean {
  const slices = new Map<string, boolean>();
  for (const { worldIdentity, zone, context } of captures)
    slices.set(JSON.stringify([worldIdentity, zone.guid, zone.generation, context.slice]), false);
  let remaining = slices.size;
  for (const row of rows.values()) {
    if (row.targetName !== targetName) continue;
    const key = JSON.stringify([row.worldIdentity, row.zoneGuid, row.zoneGeneration, row.slice]);
    const seen = slices.get(key);
    if (seen === undefined) return false;
    if (!seen) {
      slices.set(key, true);
      remaining--;
    }
  }
  return remaining === 0;
}

export function planWaterInfoTargets(
  captures: readonly WaterInfoZoneCapture[],
  history: WaterInfoTargetHistory,
  frameGeneration: number,
): readonly WaterInfoPublicationTarget[] {
  const previousPublication = history.publication;
  const targetFormats = [
    ...new Set(captures.map((capture) => targetFormatForContext(capture.context.format))),
  ].sort();
  return Object.freeze(
    targetFormats.map((targetFormat) => {
      const matchingCaptures = captures.filter(
        (capture) => targetFormatForContext(capture.context.format) === targetFormat,
      );
      const sourceDigest = waterInfoTargetDigest(matchingCaptures, targetFormat);
      const activeTarget = history.activeTargets.get(targetFormat);
      const activeDigest = activeTarget?.sourceDigest;
      const candidateEpoch =
        (activeTarget?.epoch ?? 0) +
        (activeDigest === undefined || activeDigest === sourceDigest ? 0 : 1);
      const candidateBank: 0 | 1 =
        activeDigest === sourceDigest ? (activeTarget?.bank === 0 ? 1 : 0) : 0;
      const candidateName = targetNameForFormat(targetFormat, candidateEpoch, candidateBank);
      const activeName =
        activeDigest === sourceDigest
          ? targetNameForFormat(targetFormat, activeTarget?.epoch ?? 0, activeTarget?.bank ?? 0)
          : undefined;
      const previousTarget =
        activeName === undefined
          ? undefined
          : previousPublication?.targets.find((target) => target.targetName === activeName);
      let width = 0;
      let height = 0;
      let layers = 0;
      for (const { context } of matchingCaptures) {
        width = Math.max(width, context.widthPx);
        height = Math.max(height, context.heightPx);
        layers = Math.max(layers, context.slice + 1);
      }
      const reusable =
        previousTarget !== undefined &&
        previousTarget.sourceDigest === sourceDigest &&
        previousTarget.targetFormat === targetFormat &&
        previousTarget.width === width &&
        previousTarget.height === height &&
        previousTarget.layers === layers &&
        previousPublication !== undefined &&
        sameWaterInfoSlices(matchingCaptures, previousPublication.rows, previousTarget.targetName);
      if (reusable) return Object.freeze({ ...previousTarget, write: false });
      return Object.freeze({
        targetName: candidateName,
        targetFormat,
        bank: candidateBank,
        epoch: candidateEpoch,
        write: true,
        sourceDigest,
        contentFrameGeneration: frameGeneration,
        width,
        height,
        layers,
        graphResourceVersion: matchingCaptures
          .map((capture) => capture.context.graphResourceVersion)
          .sort()
          .join('|'),
      });
    }),
  );
}

export interface WaterInfoViewFrame {
  readonly viewIdentity: string;
  readonly deviceGeneration: number;
  readonly frameGeneration: number;
  readonly history: WaterInfoTargetHistory;
  readonly captures: readonly WaterInfoZoneCapture[];
  readonly systems: readonly Readonly<{
    worldId: number;
    worldIdentity: string;
    system: WaterSystem;
  }>[];
  readonly beginProfileWork?: NonNullable<RenderFeaturePlanContext['beginProfileWork']>;
  readonly publication: WaterInfoFramePublication;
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

export function waterInfoFrameDataKind(
  value: unknown,
): 'publication-input' | 'feature-frame' | undefined {
  try {
    if (!isWaterInfoWireRecord(value)) return undefined;
    if (value.kind === 'forgeax-water-info-input') return 'publication-input';
    if (value.kind === 'forgeax-water-info-frame') return 'feature-frame';
    return undefined;
  } catch {
    return undefined;
  }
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

function textureTarget(
  name: string,
  format: 'rgba16float' | 'rgba32float' | 'depth32float',
  width: number,
  height: number,
  layers: number,
  allocationKey = name,
  baseArrayLayer = 0,
  arrayLayerCount = layers,
  forceArrayView = false,
  lifetime: 'transient' | 'persistent' = 'transient',
) {
  return {
    kind: 'graph-texture' as const,
    name,
    allocationKey,
    descriptor: {
      format,
      size: { width, height, depthOrArrayLayers: layers },
      sampleCount: 1,
      dimension: '2d' as const,
      usage:
        GPU_TEXTURE_USAGE_COPY_SRC |
        (lifetime === 'persistent'
          ? GPU_TEXTURE_USAGE_STORAGE_BINDING | GPU_TEXTURE_USAGE_TEXTURE_BINDING
          : 0),
      lifetime,
    },
    view: {
      dimension: (forceArrayView || arrayLayerCount > 1 ? '2d-array' : '2d') as '2d' | '2d-array',
      baseArrayLayer,
      arrayLayerCount,
    },
  };
}

function computeProgram(
  name: string,
  wgsl: string,
  entry: string,
  entries: readonly BindGroupLayoutEntry[],
) {
  return {
    kind: 'compute-program' as const,
    name,
    preparePipelines: true,
    program: { wgsl, entryPoints: [entry], bindings: [{ entries }] },
  };
}

function validateWaterInfoWorkLimits(frame: WaterInfoViewFrame, context: RenderFeaturePlanContext) {
  const plan = frame.publication.waveUploadPlan;
  const maxBufferSize = context.limits?.maxBufferSize ?? 256 * 1024 * 1024;
  const maxStorageBindingSize = context.limits?.maxStorageBufferBindingSize ?? 128 * 1024 * 1024;
  const storageBuffers = [
    ['body data', plan.bodyBuffer, WATER_BODY_DATA_STRIDE_BYTES],
    ['Gerstner waves', plan.waveBuffer, 48],
    ['Baked descriptors', plan.bakedDescriptorBuffer, 48],
    ['Baked samples', plan.bakedSamplesBuffer, 16],
  ] as const;
  for (const [label, bytes, minimumSize] of storageBuffers) {
    const bindingSize = Math.max(minimumSize, bytes.byteLength);
    if (bindingSize > maxBufferSize || bindingSize > maxStorageBindingSize)
      return err(
        featureFailure(
          `Water ${label} storage buffer within device maxBufferSize and maxStorageBufferBindingSize`,
          {
            viewIdentity: frame.viewIdentity,
            bytes: bindingSize,
            maxBufferSize,
            maxStorageBufferBindingSize: maxStorageBindingSize,
          },
        ),
      );
  }
  const maxLayers = context.limits?.maxTextureArrayLayers ?? MAX_WATER_INFO_SLICES;
  const maxDimension = context.limits?.maxTextureDimension2D ?? 8192;
  for (const target of frame.publication.targets) {
    if (target.layers > maxLayers)
      return err(
        featureFailure('WaterInfo array layer count within device maxTextureArrayLayers', {
          targetName: target.targetName,
          requested: target.layers,
          maxTextureArrayLayers: maxLayers,
        }),
      );
    if (target.width > maxDimension || target.height > maxDimension)
      return err(
        featureFailure('WaterInfo extent within maxTextureDimension2D', {
          targetName: target.targetName,
          width: target.width,
          height: target.height,
          maxTextureDimension2D: maxDimension,
        }),
      );
  }
  for (const capture of frame.captures)
    for (const vertices of [
      capture.waterVertices,
      capture.groundVertices,
      capture.dilationVertices,
    ])
      if (vertices.byteLength > maxBufferSize)
        return err(
          featureFailure('WaterInfo raster vertex stream within maxBufferSize', {
            zoneGuid: capture.zoneGuid,
            bytes: vertices.byteLength,
            maxBufferSize,
          }),
        );

  return undefined;
}

export function makeWork(
  frame: WaterInfoViewFrame,
  context: RenderFeaturePlanContext,
): Result<RenderFeatureWork, RenderError> {
  if (frame.publication.targets.length === 0)
    return ok({ scope: { view: frame.viewIdentity }, resources: [], passes: [] });
  const deviceFailure = validateWaterInfoWorkLimits(frame, context);
  if (deviceFailure !== undefined) return deviceFailure;

  const programName = (
    stage:
      | 'raster-water'
      | 'raster-ground'
      | 'raster-dilation'
      | 'merge'
      | 'blur'
      | 'finalize'
      | 'clear'
      | 'retain',
    format: 'rgba16float' | 'rgba32float',
  ) => `water-info-${stage}-program-${format}`;
  const texView = (target: string): RenderFeatureResourceDeclaration => ({
    kind: 'prepared-gpu-resource',
    name: `${target}-view`,
    resource: { kind: 'texture-view', value: undefined },
    logicalTarget: target,
  });
  const texBinding = (
    binding: number,
    sampleType: 'float' | 'unfilterable-float',
    viewDimension: '2d' | '2d-array' = '2d',
  ): BindGroupLayoutEntry => ({ binding, visibility: 4, texture: { sampleType, viewDimension } });
  const storageTex = (
    binding: number,
    format: 'rgba16float' | 'rgba32float',
    viewDimension: '2d' | '2d-array' = '2d',
  ): BindGroupLayoutEntry => ({
    binding,
    visibility: 4,
    storageTexture: { access: 'write-only', format, viewDimension },
  });
  const readBuf = (binding: number): BindGroupLayoutEntry => ({
    binding,
    visibility: 4,
    buffer: { type: 'read-only-storage' },
  });
  const graphicsProgram = (
    name: string,
    shader: string,
    outputFormat: 'rgba16float' | 'rgba32float',
    renderState: MaterialRenderState = {
      cullMode: 'none',
      depthCompare: 'greater',
      depthWriteEnabled: true,
    },
  ): RenderFeatureResourceDeclaration => ({
    kind: 'graphics-program',
    name,
    program: {
      shader,
      preparePipelines: true,
      vertexLayout: 'water-info-position-flow',
      colorFormats: [outputFormat],
      depthFormat: 'depth32float',
      sampleCount: 1,
      topology: 'triangle-list',
      renderState,
    },
  });
  const computeBindings = (
    name: string,
    stage: 'merge' | 'blur' | 'finalize' | 'clear' | 'retain',
    outputFormat: 'rgba16float' | 'rgba32float',
    ...entryResources: string[]
  ): RenderFeatureResourceDeclaration => ({
    kind: 'compute-bindings',
    name,
    program: programName(stage, outputFormat),
    entries: entryResources.map((resource, binding) => ({ binding, resource })),
  });
  const resources: RenderFeatureResourceDeclaration[] = [];
  const declareTargetsAndPrograms = (): void => {
    for (const target of frame.publication.targets) {
      resources.push(
        {
          ...textureTarget(
            target.targetName,
            target.targetFormat,
            target.width,
            target.height,
            target.layers,
            target.targetName,
            0,
            target.layers,
            true,
            'persistent',
          ),
          materialSource: true,
        },
        texView(target.targetName),
      );
    }
    const targetFormats = [
      ...new Set(frame.publication.targets.map((target) => target.targetFormat)),
    ];
    const writableFormats = new Set(
      frame.publication.targets
        .filter((target) => target.write)
        .map((target) => target.targetFormat),
    );
    const rasterStages = [
      ['raster-water', WATER_INFO_RASTER_WATER_ID],
      ['raster-ground', WATER_INFO_RASTER_GROUND_ID],
      ['raster-dilation', WATER_INFO_RASTER_DILATION_ID],
    ] as const;
    for (const outputFormat of targetFormats) {
      const sampledFloatType = outputFormat === 'rgba32float' ? 'unfilterable-float' : 'float';
      if (writableFormats.has(outputFormat)) {
        for (const [stage, shader] of rasterStages) {
          const name = programName(stage, outputFormat);
          resources.push(graphicsProgram(name, shader, outputFormat), {
            kind: 'graphics-bindings',
            name: `${name}-bindings`,
            program: name,
            values: {},
          });
        }
        resources.push(
          computeProgram(
            programName('merge', outputFormat),
            waterInfoMergeWgsl(outputFormat),
            'merge',
            [
              texBinding(0, sampledFloatType),
              texBinding(1, sampledFloatType),
              texBinding(2, sampledFloatType),
              readBuf(3),
              storageTex(4, outputFormat),
            ],
          ),
          computeProgram(
            programName('blur', outputFormat),
            waterInfoBlurWgsl(outputFormat),
            'blur',
            [texBinding(0, sampledFloatType), readBuf(1), storageTex(2, outputFormat)],
          ),
          computeProgram(
            programName('finalize', outputFormat),
            waterInfoFinalizeWgsl(outputFormat),
            'finalize',
            [texBinding(0, sampledFloatType), readBuf(1), storageTex(2, outputFormat, '2d-array')],
          ),
          computeProgram(
            programName('clear', outputFormat),
            waterInfoClearWgsl(outputFormat),
            'clear',
            [storageTex(0, outputFormat, '2d-array')],
          ),
        );
      }
      resources.push(
        computeProgram(programName('retain', outputFormat), WATER_INFO_RETAIN_WGSL, 'retain', [
          texBinding(0, sampledFloatType, '2d-array'),
        ]),
      );
    }
    for (const target of frame.publication.targets) {
      const stage = target.write ? 'clear' : 'retain';
      resources.push(
        computeBindings(
          `water-info-${stage}-bindings-${target.targetName}`,
          stage,
          target.targetFormat,
          `${target.targetName}-view`,
        ),
      );
    }
  };
  declareTargetsAndPrograms();
  const passes: RenderFeatureWork['passes'][number][] = [];
  const writableCaptures = frame.captures.filter((capture) =>
    frame.publication.targets.some(
      (target) =>
        target.write && target.targetFormat === targetFormatForContext(capture.context.format),
    ),
  );
  const appendCaptureWork = (capture: WaterInfoZoneCapture, index: number) => {
    const suffix = String(index);
    const outputFormat = targetFormatForContext(capture.context.format);
    const arrayTargetName = requireWaterValue(
      frame.publication.targets.find(
        (target) => target.targetFormat === outputFormat && target.write,
      ),
    ).targetName;
    const params: WaterInfoGpuZoneParams = {
      width: capture.context.widthPx,
      height: capture.context.heightPx,
      blurRadius: capture.context.blurRadius,
      slice: capture.context.slice,
      centerXZ: capture.context.centerXZ,
      extentXZ: capture.context.extentXZ,
      waterYMinM: capture.context.waterYMinM,
      waterYMaxM: capture.context.waterYMaxM,
      groundYMinM: capture.context.groundYMinM,
      captureZM: capture.captureZM,
      triangleOffset: 0,
      triangleCount: 0,
      undergroundDilationOffsetM: UNDERGROUND_DILATION_OFFSET_M,
      maxVelocityMPerSec: MAX_VELOCITY_M_PER_SEC,
    };
    const waterRaw = `water-info-water-raster-${suffix}`;
    const groundRaw = `water-info-ground-raster-${suffix}`;
    const dilationRaw = `water-info-dilation-raster-${suffix}`;
    const depth = `water-info-depth-${suffix}`;
    const merged = `water-info-merged-${suffix}`;
    const blurred = `water-info-blurred-${suffix}`;
    const row = `water-info-zone-${suffix}`;
    const mergeBindings = `water-info-merge-bindings-${suffix}`;
    const blurBindings = `water-info-blur-bindings-${suffix}`;
    const finalBindings = `water-info-finalize-bindings-${suffix}`;
    const waterVertices = `water-info-water-vertices-${suffix}`;
    const groundVertices = `water-info-ground-vertices-${suffix}`;
    const dilationVertices = `water-info-dilation-vertices-${suffix}`;
    for (const name of [waterRaw, groundRaw, dilationRaw, merged, blurred])
      resources.push(
        textureTarget(name, outputFormat, capture.context.widthPx, capture.context.heightPx, 1),
        texView(name),
      );
    resources.push(
      textureTarget(depth, 'depth32float', capture.context.widthPx, capture.context.heightPx, 1),
      ...(
        [
          [waterVertices, capture.waterVertices],
          [groundVertices, capture.groundVertices],
          [dilationVertices, capture.dilationVertices],
        ] as const
      ).map(([name, data]) => ({
        kind: 'vertex-data' as const,
        name,
        layout: 'water-info-position-flow' as const,
        data: data.length === 0 ? new Float32Array(6) : data,
      })),
      {
        kind: 'buffer',
        name: row,
        size: 64,
        usage: ['storage'],
        data: encodeWaterInfoGpuZoneParams(params),
      },
      computeBindings(
        mergeBindings,
        'merge',
        outputFormat,
        `${waterRaw}-view`,
        `${groundRaw}-view`,
        `${dilationRaw}-view`,
        row,
        `${merged}-view`,
      ),
      computeBindings(blurBindings, 'blur', outputFormat, `${merged}-view`, row, `${blurred}-view`),
      computeBindings(
        finalBindings,
        'finalize',
        outputFormat,
        `${blurred}-view`,
        row,
        `${arrayTargetName}-view`,
      ),
    );
    const groups: readonly [number, number, number] = [
      Math.ceil(capture.context.widthPx / WORKGROUP),
      Math.ceil(capture.context.heightPx / WORKGROUP),
      1,
    ];
    const waterDraws: import('../features/plan').RenderFeatureDrawDeclaration[] = [];
    for (let drawIndex = 0; drawIndex < (capture.waterDraws?.length ?? 0); drawIndex++) {
      const draw = requireWaterValue(requireWaterValue(capture.waterDraws)[drawIndex]);
      if (draw.vertexCount === 0) continue;
      let program = programName('raster-water', outputFormat);
      let bindings = [`${program}-bindings`];
      if (draw.material !== undefined) {
        const material = draw.material;
        const resolved = context.resolveAsset?.(material.handle, material.revision);
        if (resolved?.ok !== true || resolved.value.kind !== 'material')
          return err(
            featureFailure('the exact published WaterInfo material revision', {
              world: capture.worldId,
              bodyGuid: draw.bodyGuid,
              handle: material.handle,
              revision: material.revision,
              ...(resolved?.ok === false ? { cause: resolved.error } : {}),
            }),
          );
        program = `water-info-body-program-${suffix}-${drawIndex}`;
        const viewBinding = `${program}-view`;
        resources.push(
          graphicsProgram(program, material.shader, outputFormat, material.renderState),
          { kind: 'graphics-bindings', name: viewBinding, program, values: { group: 0 } },
        );
        bindings = [viewBinding];
        if (material.bindings === 'render-material') {
          const parameterBinding = `${program}-parameters`;
          resources.push({
            kind: 'graphics-bindings',
            name: parameterBinding,
            program,
            values: {
              group: 1,
              material: {
                world: capture.worldId,
                handle: material.handle,
                revision: material.revision,
              },
            },
          });
          bindings.push(parameterBinding);
        }
      }
      waterDraws.push({
        program,
        bindings,
        vertexData: [{ slot: 0, resource: waterVertices }],
        draw: {
          kind: 'draw',
          vertexCount: draw.vertexCount,
          firstVertex: draw.firstVertex,
          instanceCount: 1,
        },
      });
    }
    passes.push(
      ...[
        {
          name: waterRaw,
          target: waterRaw,
          program: programName('raster-water', outputFormat),
          vertices: waterVertices,
          count: capture.waterVertices.length / 6,
        },
        {
          name: groundRaw,
          target: groundRaw,
          program: programName('raster-ground', outputFormat),
          vertices: groundVertices,
          count: capture.groundVertices.length / 6,
        },
        {
          name: dilationRaw,
          target: dilationRaw,
          program: programName('raster-dilation', outputFormat),
          vertices: dilationVertices,
          count: capture.dilationVertices.length / 6,
        },
      ].map((raster) => ({
        kind: 'raster' as const,
        name: raster.name,
        colorAttachments: [
          {
            target: raster.target,
            format: outputFormat,
            loadOp: 'clear' as const,
            storeOp: 'store' as const,
          },
        ],
        depthStencilAttachment: {
          target: depth,
          format: 'depth32float' as const,
          depthClearValue: 1,
          depthLoadOp: 'clear' as const,
          depthStoreOp: 'store' as const,
        },
        draws:
          raster.target === waterRaw && capture.waterDraws !== undefined
            ? waterDraws
            : raster.count === 0
              ? []
              : [
                  {
                    program: raster.program,
                    bindings: [`${raster.program}-bindings`],
                    vertexData: [{ slot: 0, resource: raster.vertices }],
                    draw: { kind: 'draw' as const, vertexCount: raster.count, instanceCount: 1 },
                  },
                ],
      })),
      ...(
        [
          [`water-info-merge-${suffix}`, 'merge', mergeBindings],
          [`water-info-flow-blur-${suffix}`, 'blur', blurBindings],
          [`water-info-finalize-${suffix}`, 'finalize', finalBindings],
        ] as const
      ).map(([name, stage, bindings]) => ({
        kind: 'compute' as const,
        name,
        program: programName(stage, outputFormat),
        bindings,
        dispatches: [{ kind: 'direct' as const, entryPoint: stage, workgroups: groups }],
      })),
    );
    return undefined;
  };
  for (let index = 0; index < writableCaptures.length; index += 1) {
    const captureFailure = appendCaptureWork(requireWaterValue(writableCaptures[index]), index);
    if (captureFailure !== undefined) return captureFailure;
  }
  passes.unshift(
    ...frame.publication.targets
      .filter((target) => !target.write)
      .map((target) => ({
        kind: 'compute' as const,
        name: `water-info-retain-${target.targetName}`,
        program: programName('retain', target.targetFormat),
        bindings: `water-info-retain-bindings-${target.targetName}`,
        dispatches: [
          { kind: 'direct' as const, entryPoint: 'retain', workgroups: [1, 1, 1] as const },
        ],
      })),
    ...frame.publication.targets
      .filter((target) => target.write)
      .map((target) => ({
        kind: 'compute' as const,
        name: `water-info-clear-array-${target.targetName}`,
        program: programName('clear', target.targetFormat),
        bindings: `water-info-clear-bindings-${target.targetName}`,
        dispatches: [
          {
            kind: 'direct' as const,
            entryPoint: 'clear',
            workgroups: [
              Math.ceil(target.width / WORKGROUP),
              Math.ceil(target.height / WORKGROUP),
              target.layers,
            ] as const,
          },
        ],
      })),
  );
  return ok({ scope: { view: frame.viewIdentity }, resources, passes });
}
