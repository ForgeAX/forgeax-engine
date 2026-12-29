import {
  type AssetRegistry,
  VIDEO_SOURCE_PROVIDER_KEY,
  videoSourceExtent,
} from '@forgeax/engine-assets-runtime';
import { runtimeAssetReference, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import {
  Entity,
  type EntityHandle,
  Time,
  type TimeResource,
  type World,
} from '@forgeax/engine-ecs';
import { componentDefinition } from '@forgeax/engine-ecs/internal';
import { readMutationEpoch } from '@forgeax/engine-ecs/projection';
import { createWorldReplicaSource } from '@forgeax/engine-ecs/replica';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import {
  deriveVertexCount,
  deriveVertexLayoutProjection,
  meshAttributeChannels,
  meshAttributeLayout,
} from '@forgeax/engine-geometry';
import {
  Camera,
  CameraView,
  CubeCamera,
  EDITOR_ASSISTANCE_LIMITS,
  type FeatureTextureReadbackResult,
  getActiveCamera,
  MeshFilter,
  MeshRenderer,
  PlanarReflection,
  type RenderFeature,
  type RenderFeatureCompletion,
  type RenderFeatureSubmission,
  type RenderTarget,
  type RenderTargetDescriptor,
  type RenderTargetTextureSource,
  type RenderTargetTextureSourceOptions,
  readEditorAssistance,
  readLightFunctionAtlasSettings,
} from '@forgeax/engine-render';
import {
  type CameraSnapshot,
  collectRenderWorldAssetDependencies,
  getTransparentSortConfig,
  isRenderTextureSourceToken,
  MESH_DRAW_PARAMETER_FLOATS,
  renderTextureSourceKey,
  resolveRenderTargetMaterialSource,
  type SourceMaterialProgramDemand,
  type TransparentSortConfig,
} from '@forgeax/engine-render/internal';
import { writePoseMatrixAt } from '@forgeax/engine-render/kernel';
import { buildEditorAssistanceSourceFrame } from '@forgeax/engine-render-kernel';
import {
  ChildOf,
  Children,
  DEBUG_LINE_VERTEX_FLOATS,
  type DebugLineLayers,
  DebugLines,
  GlobalTransform,
  registerPropagateTransforms,
  Transform,
} from '@forgeax/engine-scene';
import type {
  MaterialRuntimeArtifact,
  MaterialShaderByteEntry,
  MaterialShaderEntry,
} from '@forgeax/engine-shader';
import {
  type Asset,
  err,
  isMaterialTextureParameterType,
  type MaterialAsset,
  type MaterialRasterSourceRecipe,
  type MeshAsset,
  ok,
  type Result,
} from '@forgeax/engine-types';
import type { RhiCaps } from '@forgeax/engine-types/internal/rhi';
import type { PublishedAssetPatch } from './asset-patch';
import { renderMaterialContext } from './prepared-mesh-source';
import { capturePublicationProgram } from './programs';
import {
  buildAddedAssetVersions,
  buildPacketAssetRow,
  buildRetiredAssetVersions,
  checkPreparedMeshRow,
  collectRowMaterialProjections,
  expandRootGuidReferences,
  formatFeatureSourceFailure,
  PublishedAssetClosure,
  PublishedMaterialProjections,
  ReceivingMaterialProjections,
  resolveCurrentFeatureAsset,
  stageFeatureAssetVersion,
  type VersionEntry,
} from './publisher-closure';
import type {
  DispatchEntry,
  ExtractedFrame,
  MaterialSnapshot,
  RenderableSnapshot,
} from './render-scene-types';
import { getRenderWorldComponents } from './render-world-components';
import { createRenderTargetAuthoring } from './target-authoring';
export type RenderTargetAuthoring = Pick<
  ReturnType<typeof createRenderTargetAuthoring>,
  | 'createRenderTarget'
  | 'resizeRenderTarget'
  | 'createRenderTargetTextureSource'
  | 'destroyRenderTarget'
>;
export interface PublishedRenderTarget {
  readonly id: number;
  readonly token: RenderTarget;
  readonly descriptor: RenderTargetDescriptor;
}
export interface PublishedRenderTargetSource {
  readonly token: RenderTargetTextureSource;
  readonly target: RenderTarget;
  readonly options: RenderTargetTextureSourceOptions;
}
export class RenderPublicationTargetOwner {
  private readonly host = createRenderTargetAuthoring();
  private readonly ids = new WeakMap<object, number>();
  private nextId = 0;
  readonly authoring: RenderTargetAuthoring = this.host;
  snapshot(): readonly PublishedRenderTarget[] {
    return this.host.descriptions().map(({ target, descriptor }) => {
      let id = this.ids.get(target);
      if (id === undefined) {
        id = ++this.nextId;
        this.ids.set(target, id);
      }
      return { id, token: target, descriptor };
    });
  }
  dispose(): void {
    this.host.dispose();
  }
}
export interface MeshPipelinePreparation {
  readonly materials: RenderPublication['materials'];
  readonly entity: number;
  readonly transform: RenderableSnapshot['transform'];
  readonly template: RenderPublicationTemplate;
  readonly programs: RenderPublication['programs'];
}
export type RenderPublicationMetadata = Omit<
  ExtractedFrame,
  | 'renderables'
  | 'waterMeshOwnerRefreshes'
  | 'featureVisibilitySnapshots'
  | 'dispatch'
  | 'visibilitySnapshot'
  | 'hiddenEntityReports'
>;
export interface RenderPublicationTemplate {
  readonly snapshot: Omit<
    RenderableSnapshot,
    'entityKey' | 'transform' | 'material' | 'materials' | 'materialOverrides'
  > & {
    readonly material: number;
    readonly materials: readonly number[];
    readonly materialOverrides?: readonly number[];
  };
  readonly dispatch: readonly Omit<DispatchEntry, 'entityIndex' | 'renderableIndex'>[];
}
export type RenderPublication = RenderPublicationIdentity &
  Readonly<Record<'retiredMaterials' | 'retiredAssets', readonly number[]>> &
  Readonly<Record<'revision' | 'base' | 'sampleTimeSeconds', number>> &
  Readonly<Record<'baseline' | 'temporalReset', boolean>> &
  Readonly<Record<'upserts' | 'removed' | 'retiredJoints' | 'transformEntities', Uint32Array>> & {
    readonly assetPatches: readonly PublishedAssetPatch[];
    readonly assets: readonly (Readonly<Record<'handle' | 'revision', number>> & {
      readonly [K in 'guid' | 'sourceKey']?: string;
    } & {
      readonly materialProjection?:
        | import('@forgeax/engine-assets-runtime').MaterialRenderProjection
        | null;
      readonly value: Asset;
      readonly materialProjectionSource?: number;
    })[];
    readonly transforms: Float32Array;
    readonly programs: readonly (
      | {
          readonly key: string;
          readonly shader: MaterialShaderEntry;
          readonly artifact?: MaterialRuntimeArtifact;
        }
      | {
          readonly key: string;
          readonly shader: { readonly sourceEncoding: 'utf8' } & Omit<
            MaterialShaderByteEntry,
            'bytes' | 'digest'
          >;
          readonly artifact: MaterialRuntimeArtifact;
        }
      | {
          readonly key: string;
          readonly shader: { readonly sourceEncoding: 'raster-source' } & Omit<
            MaterialShaderByteEntry,
            'bytes' | 'digest'
          >;
          readonly recipe: MaterialRasterSourceRecipe;
          readonly artifact?: never;
        }
    )[];
    readonly features: readonly {
      readonly identity: string;
      readonly data: unknown;
      readonly failure?: import('@forgeax/engine-render/internal').RenderFeatureSourceFailure;
      readonly hiddenEntities?: readonly import('@forgeax/engine-render').RenderFeatureHiddenEntityReport[];
      readonly fullscreen?: import('@forgeax/engine-render/internal').FullscreenRenderFeatureDeclaration;
    }[];
    readonly targetSources: readonly PublishedRenderTargetSource[];
    readonly targets: readonly PublishedRenderTarget[];
    readonly videoFrames: readonly (Readonly<Record<'entity' | 'clip', number>> & {
      readonly frame: VideoFrame;
    })[];
    readonly templates: readonly RenderPublicationTemplate[];
    readonly metadata: RenderPublicationMetadata;
    readonly transparentSort: TransparentSortConfig;
    readonly time: TimeResource;
    readonly materials: readonly {
      readonly id: number;
      readonly value: import('./render-scene-types').MaterialSnapshot;
    }[];
    readonly canvasFrames?: readonly PublishedCanvasFrame[];
    readonly surfaceDynamicInputs?: readonly import('@forgeax/engine-render/internal').PublishedSurfaceDynamicInput[];
    readonly drawParameters?: PublishedDrawParameters | undefined;
    readonly replica?: import('@forgeax/engine-ecs/replica').WorldReplicaDelta | undefined;
    readonly debugLines?: Float32Array | undefined;
    readonly preparedAssets?: readonly (Readonly<Record<'handle' | 'revision', number>> & {
      readonly [K in 'guid' | 'sourceKey']?: string;
    })[];
    readonly assetVersions?: readonly ({
      readonly handle: number;
      readonly revision: number;
    } & (
      | { readonly value: Asset; readonly preparedRevision?: never }
      | { readonly preparedRevision: number; readonly value?: never }
    ))[];
    readonly retiredAssetVersions?: readonly {
      readonly handle: number;
      readonly revision: number;
    }[];
  };
export type PublishedAssetVersion = Extract<
  NonNullable<RenderPublication['assetVersions']>[number],
  { readonly value: Asset }
>;
export type RenderPublicationRows = Pick<
  RenderPublication,
  'materials' | 'templates' | 'upserts' | 'transformEntities' | 'transforms'
>;
const MATERIAL_HANDLE_KEYS = [
  'materialHandle',
  'baseColorTexture',
  'metallicRoughnessTexture',
  'normalTexture',
  'emissiveTexture',
  'occlusionTexture',
] as const satisfies readonly (keyof MaterialSnapshot)[];
export function collectMaterialDependencies(material: MaterialSnapshot, into: Set<number>): void {
  for (const key of MATERIAL_HANDLE_KEYS) if (material[key]) into.add(material[key]);
  for (const handle of material.textureHandles?.values() ?? []) into.add(handle);
  for (const handle of material.samplerHandles?.values() ?? []) into.add(handle);
}
function collectRowMaterials(
  materials: RenderableSnapshot['materialOverrides'],
  handles: Set<number>,
  exactVersionAvailable?: (handle: number, revision: number) => boolean,
): void {
  if (materials === undefined) return;
  for (const material of materials) {
    if (material === undefined) continue;
    const snapshot = material.snapshot;
    const source = exactVersionAvailable === undefined ? undefined : snapshot.sourceAssets;
    if (source === undefined || exactVersionAvailable === undefined) {
      collectMaterialDependencies(snapshot, handles);
      continue;
    }
    const needed = new Set<number>();
    collectMaterialDependencies(snapshot, needed);
    for (const asset of source.assets) {
      const handle = asset.handle;
      if (needed.has(handle) && exactVersionAvailable(handle, asset.revision))
        needed.delete(handle);
      if (needed.size === 0) break;
    }
    for (const handle of needed) handles.add(handle);
  }
}
type DependencyRow = Pick<
  RenderableSnapshot,
  'assetHandle' | 'materials' | 'materialOverrides' | 'terrain' | 'glyph' | 'skinBinding'
>;
export function collectPublicationDependencies(
  row: DependencyRow,
  handles: Set<number>,
  exactVersionAvailable?: (handle: number, revision: number) => boolean,
): void {
  const special = row.glyph !== undefined ? row.glyph.font : row.terrain?.handle;
  if (special !== undefined) {
    handles.add(special);
    return;
  }
  if (row.assetHandle !== undefined) handles.add(row.assetHandle);
  if (row.skinBinding !== undefined) handles.add(row.skinBinding.skeleton);
  collectRowMaterials(row.materials, handles, exactVersionAvailable);
  collectRowMaterials(row.materialOverrides, handles, exactVersionAvailable);
}
export interface PublishedDrawParameters {
  readonly entities: Uint32Array;
  readonly values: Float32Array;
  readonly removed: Uint32Array;
}
export class OwnedDrawParameterColumns implements PublishedDrawParameters {
  readonly entities: Uint32Array<ArrayBuffer>;
  readonly values: Float32Array<ArrayBuffer>;
  readonly removed: Uint32Array<ArrayBuffer>;
  constructor(count: number, removed: number) {
    const words = count * MESH_DRAW_PARAMETER_FLOATS;
    const backing = new ArrayBuffer(4 * (count + words + removed));
    this.entities = new Uint32Array(backing, 0, count);
    this.values = new Float32Array(backing, 4 * count, words);
    this.removed = new Uint32Array(backing, 4 * (count + words), removed);
  }
}

export {
  type PreparedPublishedMeshResidency,
  type PublishedMeshPreparation,
  type PublishedMeshPreparationOptions,
  type PublishedMeshTransferReservation,
  type PublishedRenderFrameInput,
  RenderPublicationError,
  type RenderPublicationIdentity,
} from '@forgeax/engine-render';
export {
  drawParameterComponent,
  type PublishedCanvasFrame,
  type ReceivedCanvasFrame,
  type RenderPublicationFailure,
  readDrawParameters,
} from '@forgeax/engine-render/internal';

import { RenderPublicationError, type RenderPublicationIdentity } from '@forgeax/engine-render';
import type { PublishedCanvasFrame } from '@forgeax/engine-render/internal';

export { meshAttributeChannels };

const RASTER_FLOAT_KEYS: ReadonlySet<string> = new Set(
  'position,normal,uv,tangent,uv1,uv2,uv3,uv4,uv5,uv6,uv7,color'.split(','),
);
export function packedRowsEligible(mesh: MeshAsset): boolean {
  if (
    mesh.kind !== 'mesh' ||
    !(mesh.vertices instanceof Float32Array) ||
    mesh.vertices.length === 0 ||
    mesh.indices === undefined ||
    mesh.aabb === undefined ||
    mesh.submeshes.length === 0 ||
    mesh.cardLayout !== undefined ||
    mesh.distanceField !== undefined ||
    mesh.lods !== undefined ||
    mesh.morphTargets !== undefined ||
    mesh.morphWeights !== undefined
  )
    return false;
  for (const submesh of mesh.submeshes) if (submesh.topology !== 'triangle-list') return false;
  const keys = Object.keys(mesh.attributes);
  if (!keys.includes('position')) return false;
  if (!hasRasterAttributes(mesh, keys)) return false;
  const vertexCount = deriveVertexCount(
    mesh.vertices,
    deriveVertexLayoutProjection(mesh.attributes),
  );
  return vertexCount !== undefined && vertexCount > 0;
}
export function attributeChannelBytes(mesh: MeshAsset): number {
  let bytes = 0;
  for (const value of Object.values(mesh.attributes))
    if (value !== undefined) bytes += value.byteLength;
  return bytes;
}
function hasRasterAttributes(mesh: MeshAsset, keys: readonly string[]): boolean {
  for (const key of keys) {
    const value = (mesh.attributes as Record<string, unknown>)[key];
    if (key === 'tangentFrame' && value instanceof Uint32Array) continue;
    if (!RASTER_FLOAT_KEYS.has(key) || !(value instanceof Float32Array)) return false;
  }
  return true;
}
export interface MeshBufferVersion {
  generation: number;
}
const versions = new WeakMap<ArrayBuffer, MeshBufferVersion>();
export function ownPublishedMeshBuffers<T extends MeshAsset>(mesh: T): T {
  for (const view of [mesh.vertices, mesh.indices]) {
    if (view?.buffer instanceof ArrayBuffer && !versions.has(view.buffer))
      versions.set(view.buffer, { generation: 0 });
  }
  return mesh;
}
export function publishedMeshBufferVersion(buffer: ArrayBufferLike): MeshBufferVersion | undefined {
  return buffer instanceof ArrayBuffer ? versions.get(buffer) : undefined;
}
export function beforePublishedMeshBufferWrite(buffer: ArrayBufferLike): void {
  const version = publishedMeshBufferVersion(buffer);
  if (version !== undefined) version.generation++;
}
export const RENDER_PUBLICATION_PROTOCOL = 12;
export interface RenderPublicationMessage extends RenderPublicationIdentity {
  readonly revision: number;
  readonly record: ArrayBuffer;
  readonly side?: RenderPublicationSide;
}
export type RenderPublicationSide = {
  readonly [K in SideKey]?: RenderPublication[K];
} & {
  readonly drawParameters?: RenderPublication['drawParameters'];
  readonly replica?: RenderPublication['replica'];
  readonly debugLines?: RenderPublication['debugLines'];
  readonly metadata?: Partial<RenderPublicationMetadata>;
  readonly retiredMetadata?: readonly (keyof RenderPublicationMetadata)[];
};
const SIDE_KEYS = [
  'materials',
  'retiredMaterials',
  'templates',
  'canvasFrames',
  'videoFrames',
  'targets',
  'targetSources',
  'features',
  'surfaceDynamicInputs',
  'programs',
  'assets',
  'preparedAssets',
  'assetVersions',
  'retiredAssetVersions',
  'assetPatches',
  'retiredAssets',
] as const satisfies readonly (keyof RenderPublication)[];
type SideKey = (typeof SIDE_KEYS)[number];
const HEADER_WORDS = 16,
  HEADER_BYTES = HEADER_WORDS * 8;
const PROTOCOL = 0,
  BASE = 1,
  FLAGS = 2,
  DELTA = 3,
  ELAPSED = 4,
  MAX_DELTA = 5,
  SAMPLE_TIME = 6,
  SORT_MODE = 7,
  SORT_YZ_ALPHA = 8,
  UPSERTS = 9,
  REMOVED = 10,
  TRANSFORMS = 11,
  RETIRED_JOINTS = 12,
  UNSCALED_DELTA = 13,
  UNSCALED_ELAPSED = 14,
  TIME_SCALE = 15;
const BASELINE = 1,
  TEMPORAL_RESET = 2,
  METADATA_COMPLETE = 4;
const EMPTY: readonly never[] = Object.freeze([]);
export type RenderPublicationRecordCounts = Readonly<
  Record<'upserts' | 'removed' | 'transforms' | 'retiredJoints', number>
>;
export function renderPublicationRecordBytes(counts: RenderPublicationRecordCounts): number {
  return (
    HEADER_BYTES +
    4 * (counts.upserts + counts.removed + counts.transforms + counts.retiredJoints) +
    64 * counts.transforms
  );
}
export function renderPublicationRecordColumns(
  record: ArrayBuffer,
  counts: RenderPublicationRecordCounts,
): Pick<
  RenderPublication,
  'upserts' | 'removed' | 'transformEntities' | 'retiredJoints' | 'transforms'
> {
  let offset = HEADER_BYTES;
  const take = (length: number): Uint32Array => {
    const view = new Uint32Array(record, offset, length);
    offset += 4 * length;
    return view;
  };
  const upserts = take(counts.upserts),
    removed = take(counts.removed);
  const transformEntities = take(counts.transforms),
    retiredJoints = take(counts.retiredJoints);
  return {
    upserts,
    removed,
    transformEntities,
    retiredJoints,
    transforms: new Float32Array(record, offset, 16 * counts.transforms),
  };
}
function countsOf(packet: RenderPublication): RenderPublicationRecordCounts {
  return {
    upserts: packet.upserts.length,
    removed: packet.removed.length,
    transforms: packet.transformEntities.length,
    retiredJoints: packet.retiredJoints.length,
  };
}
function inPlace(packet: RenderPublication, counts: RenderPublicationRecordCounts): boolean {
  const record = packet.upserts.buffer;
  if (!(record instanceof ArrayBuffer)) return false;
  const at = (column: Uint32Array | Float32Array, offset: number) =>
    column.buffer === record && column.byteOffset === offset;
  const removed = HEADER_BYTES + packet.upserts.byteLength;
  const transformEntities = removed + packet.removed.byteLength;
  const retiredJoints = transformEntities + packet.transformEntities.byteLength;
  return (
    at(packet.upserts, HEADER_BYTES) &&
    at(packet.removed, removed) &&
    at(packet.transformEntities, transformEntities) &&
    at(packet.retiredJoints, retiredJoints) &&
    at(packet.transforms, retiredJoints + packet.retiredJoints.byteLength) &&
    record.byteLength >= renderPublicationRecordBytes(counts)
  );
}
const METADATA_KEYS = [
  'projectedDecals',
  'cameras',
  'auxiliaryCameras',
  'cubeCameras',
  'reflectionProbes',
  'lights',
  'lightFunctionAtlasSettings',
  'activeCamera',
  'environment',
  'environmentReady',
  'volumetricFog',
  'waterBodies',
  'waterZones',
  'terrains',
  'skylight',
  'skylightCount',
  'skybox',
  'skyboxCount',
  'fog',
  'fogFailure',
  'frustumStats',
  'cameraVisible',
  'visibilityStats',
  'materialTextureSources',
  'postProcessParams',
] as const satisfies readonly (keyof RenderPublicationMetadata)[];
type MissingMetadataKey = Exclude<keyof RenderPublicationMetadata, (typeof METADATA_KEYS)[number]>;
const METADATA_KEYS_COMPLETE: MissingMetadataKey extends never ? true : MissingMetadataKey = true;
void METADATA_KEYS_COMPLETE;
const TARGET_CAMERA_KEYS: ReadonlySet<keyof RenderPublicationMetadata> = new Set([
  'cameras',
  'auxiliaryCameras',
  'cubeCameras',
] satisfies (keyof RenderPublicationMetadata)[]);
function namesTarget(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.some((camera) => (camera as { readonly target?: unknown }).target !== undefined)
  );
}
function metadataDelta(
  metadata: RenderPublicationMetadata,
  accepted: RenderPublicationMetadata | undefined,
  targets: boolean,
): Pick<RenderPublicationSide, 'metadata' | 'retiredMetadata'> | undefined {
  if (accepted === undefined) return { metadata };
  let changed: Record<string, unknown> | undefined;
  let retired: (keyof RenderPublicationMetadata)[] | undefined;
  for (const key of METADATA_KEYS) {
    const next = metadata[key],
      previous = accepted[key];
    if (next === previous && !(targets && TARGET_CAMERA_KEYS.has(key) && namesTarget(next)))
      continue;
    if (next === undefined) {
      retired ??= [];
      retired.push(key);
      continue;
    }
    changed ??= {};
    changed[key] = next;
  }
  if (changed === undefined && retired === undefined) return undefined;
  return {
    ...(changed === undefined ? {} : { metadata: changed as Partial<RenderPublicationMetadata> }),
    ...(retired === undefined ? {} : { retiredMetadata: retired }),
  };
}
export function encodeRenderPublication(
  packet: RenderPublication,
  accepted?: RenderPublicationMetadata,
): RenderPublicationMessage {
  const counts = countsOf(packet);
  if (packet.transforms.length !== 16 * counts.transforms)
    throw new RenderPublicationError({ reason: 'shape', subject: 'transform columns' });
  let record: ArrayBuffer;
  if (inPlace(packet, counts)) record = packet.upserts.buffer as ArrayBuffer;
  else {
    record = new ArrayBuffer(Math.max(256, renderPublicationRecordBytes(counts)));
    const columns = renderPublicationRecordColumns(record, counts);
    columns.upserts.set(packet.upserts);
    columns.removed.set(packet.removed);
    columns.transformEntities.set(packet.transformEntities);
    columns.retiredJoints.set(packet.retiredJoints);
    columns.transforms.set(packet.transforms);
  }
  const header = new Float64Array(record, 0, HEADER_WORDS);
  header[PROTOCOL] = RENDER_PUBLICATION_PROTOCOL;
  header[BASE] = packet.base;
  header[FLAGS] =
    (packet.baseline ? BASELINE : 0) |
    (packet.temporalReset ? TEMPORAL_RESET : 0) |
    (accepted === undefined ? METADATA_COMPLETE : 0);
  header[DELTA] = packet.time.delta;
  header[ELAPSED] = packet.time.elapsed;
  header[MAX_DELTA] = packet.time.maxDeltaSeconds;
  header[UNSCALED_DELTA] = packet.time.unscaledDelta;
  header[UNSCALED_ELAPSED] = packet.time.unscaledElapsed;
  header[TIME_SCALE] = packet.time.scale;
  header[SAMPLE_TIME] = packet.sampleTimeSeconds;
  header[SORT_MODE] = packet.transparentSort.mode;
  header[SORT_YZ_ALPHA] = packet.transparentSort.yzAlpha;
  header[UPSERTS] = counts.upserts;
  header[REMOVED] = counts.removed;
  header[TRANSFORMS] = counts.transforms;
  header[RETIRED_JOINTS] = counts.retiredJoints;
  let side: Record<string, unknown> | undefined;
  for (let index = 0; index < SIDE_KEYS.length; index++) {
    const key = SIDE_KEYS[index] as SideKey,
      value = packet[key];
    if (value === undefined || (value as readonly unknown[]).length === 0) continue;
    side ??= {};
    side[key] = value;
  }
  const metadata = metadataDelta(packet.metadata, accepted, packet.targets.length > 0);
  if (metadata !== undefined) side = { ...side, ...metadata };
  if (packet.drawParameters !== undefined) {
    side ??= {};
    side.drawParameters = packet.drawParameters;
  }
  if (packet.replica !== undefined) {
    side ??= {};
    side.replica = packet.replica;
  }
  if (packet.debugLines !== undefined) {
    side ??= {};
    side.debugLines = packet.debugLines;
  }
  return {
    source: packet.source,
    epoch: packet.epoch,
    revision: packet.revision,
    record,
    ...(side === undefined ? {} : { side: side as RenderPublicationSide }),
  };
}
export function renderPublicationRecordLength(message: RenderPublicationMessage): number {
  const header = new Float64Array(message.record, 0, HEADER_WORDS);
  return renderPublicationRecordBytes({
    upserts: header[UPSERTS] as number,
    removed: header[REMOVED] as number,
    transforms: header[TRANSFORMS] as number,
    retiredJoints: header[RETIRED_JOINTS] as number,
  });
}
function shape(subject: string): Result<never, RenderPublicationError> {
  return err(new RenderPublicationError({ reason: 'shape', subject }));
}
function count(header: Float64Array, word: number): number {
  const value = header[word] as number;
  return Number.isSafeInteger(value) && value >= 0 ? value : -1;
}
function decodeSideAndMetadata(
  side: NonNullable<RenderPublicationMessage['side']>,
  prior: RenderPublicationMetadata | undefined,
): Result<
  { metadata: RenderPublicationMetadata; decodedSide: Record<string, unknown> },
  RenderPublicationError
> {
  let metadata = prior;
  if (side.metadata !== undefined || side.retiredMetadata !== undefined) {
    const badMeta =
      side.metadata !== undefined && (typeof side.metadata !== 'object' || side.metadata === null);
    if (badMeta || (side.retiredMetadata !== undefined && !Array.isArray(side.retiredMetadata)))
      return shape('publication metadata');
    const merged: Record<string, unknown> = { ...prior, ...side.metadata };
    for (const key of side.retiredMetadata ?? EMPTY) delete merged[key];
    metadata = merged as unknown as RenderPublicationMetadata;
  }
  if (metadata === undefined) return shape('publication metadata');
  const decodedSide: Record<string, unknown> = {};
  for (const key of SIDE_KEYS) {
    const value = side[key];
    if (value !== undefined) decodedSide[key] = value;
    else if (key !== 'canvasFrames' && key !== 'surfaceDynamicInputs' && key !== 'preparedAssets')
      decodedSide[key] = EMPTY;
  }
  return ok({ metadata, decodedSide });
}
export function decodeRenderPublication(
  message: RenderPublicationMessage,
  accepted: RenderPublicationMetadata | undefined,
): Result<RenderPublication, RenderPublicationError> {
  if (
    message === null ||
    typeof message !== 'object' ||
    !(message.record instanceof ArrayBuffer) ||
    message.record.byteLength < HEADER_BYTES
  )
    return shape('publication record');
  const header = new Float64Array(message.record, 0, HEADER_WORDS);
  if (header[PROTOCOL] !== RENDER_PUBLICATION_PROTOCOL) return shape('publication protocol');
  const counts = {
    upserts: count(header, UPSERTS),
    removed: count(header, REMOVED),
    transforms: count(header, TRANSFORMS),
    retiredJoints: count(header, RETIRED_JOINTS),
  };
  const flags = header[FLAGS] as number;
  if (
    counts.upserts < 0 ||
    counts.removed < 0 ||
    counts.transforms < 0 ||
    counts.retiredJoints < 0 ||
    (flags & ~(BASELINE | TEMPORAL_RESET | METADATA_COMPLETE)) !== 0 ||
    renderPublicationRecordBytes(counts) > message.record.byteLength
  )
    return shape('publication record columns');
  const side = message.side ?? {};
  if (typeof side !== 'object' || side === null) return shape('publication side');
  if (
    side.debugLines !== undefined &&
    (!(side.debugLines instanceof Float32Array) ||
      side.debugLines.length % (DEBUG_LINE_VERTEX_FLOATS * 2) !== 0)
  )
    return shape('publication debug lines');
  const baseline = (flags & BASELINE) !== 0;
  const selectPriorMetadata = () =>
    baseline || (flags & METADATA_COMPLETE) !== 0 ? undefined : accepted;
  const sideRes = decodeSideAndMetadata(side, selectPriorMetadata());
  if (!sideRes.ok) return sideRes;
  const { metadata, decodedSide } = sideRes.value;
  return ok({
    source: message.source,
    epoch: message.epoch,
    revision: message.revision,
    base: header[BASE] as number,
    baseline,
    temporalReset: (flags & TEMPORAL_RESET) !== 0,
    time: {
      delta: header[DELTA] as number,
      elapsed: header[ELAPSED] as number,
      maxDeltaSeconds: header[MAX_DELTA] as number,
      unscaledDelta: header[UNSCALED_DELTA] as number,
      unscaledElapsed: header[UNSCALED_ELAPSED] as number,
      scale: header[TIME_SCALE] as number,
    },
    sampleTimeSeconds: header[SAMPLE_TIME] as number,
    transparentSort: {
      mode: header[SORT_MODE] as number,
      yzAlpha: header[SORT_YZ_ALPHA] as number,
    },
    metadata,
    ...renderPublicationRecordColumns(message.record, counts),
    drawParameters: side.drawParameters,
    replica: side.replica,
    ...(side.debugLines === undefined ? {} : { debugLines: side.debugLines }),
    ...(decodedSide as Pick<RenderPublication, SideKey>),
  });
}
export function renderPublicationTransfers(message: RenderPublicationMessage): ArrayBuffer[] {
  return [message.record];
}
export function renderPublicationBytes(message: RenderPublicationMessage): {
  readonly columns: number;
  readonly assets: number;
} {
  let assets = 0;
  for (const buffer of renderPublicationAssetTransfers(message)) assets += buffer.byteLength;
  for (const program of message.side?.programs ?? EMPTY)
    assets += program.artifact?.bytes.byteLength ?? 0;
  const parameters = message.side?.drawParameters;
  const parameterBytes =
    parameters === undefined
      ? 0
      : parameters.entities.byteLength +
        parameters.values.byteLength +
        parameters.removed.byteLength;
  const debugLineBytes = message.side?.debugLines?.byteLength ?? 0;
  return {
    columns: renderPublicationRecordLength(message) + parameterBytes + debugLineBytes,
    assets,
  };
}
function collectPublicationBuffers(value: unknown, buffers: Set<ArrayBuffer>): void {
  if (value instanceof ArrayBuffer) buffers.add(value);
  else if (ArrayBuffer.isView(value)) {
    if (value.buffer instanceof ArrayBuffer) buffers.add(value.buffer);
  } else if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) collectPublicationBuffers(child, buffers);
  }
}
export function publicationAssetPayloadTransfers(
  value: import('@forgeax/engine-types').Asset,
): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>();
  collectPublicationBuffers(value, buffers);
  return [...buffers];
}
export function renderPublicationAssetTransfers(message: RenderPublicationMessage): ArrayBuffer[] {
  return collectAssetTransfers(message, false);
}
export function renderPublicationSendTransfers(message: RenderPublicationMessage): ArrayBuffer[] {
  return collectAssetTransfers(message, true);
}
export function prepareRenderPublicationTransfer(
  message: RenderPublicationMessage,
  budget: number,
) {
  const transfers = renderPublicationSendTransfers(message);
  let bytes = 0;
  const charge = (length: number) => {
    bytes += length;
    if (bytes > budget)
      throw new RenderPublicationError({
        reason: 'unsupported',
        subject: `draw publication needs ${bytes} transfer bytes, above renderPublicationTransferBudgetBytes=${budget}`,
      });
  };
  for (const buffer of transfers) charge(buffer.byteLength);
  const programs = message.side?.programs;
  let ownedPrograms: RenderPublication['programs'][number][] | undefined;
  if (programs !== undefined) {
    for (let index = 0; index < programs.length; index++) {
      const row = programs[index];
      if (row?.artifact === undefined) continue;
      const { key, digest, metadata, bytes: source } = row.artifact;
      charge(source.byteLength);
      const payload = new Uint8Array(source);
      transfers.push(payload.buffer);
      ownedPrograms ??= programs.slice();
      ownedPrograms[index] = {
        ...row,
        artifact: {
          key,
          bytes: payload,
          ...(digest === undefined ? {} : { digest }),
          ...(metadata === undefined ? {} : { metadata }),
        },
      };
    }
  }
  return {
    message:
      ownedPrograms === undefined
        ? message
        : { ...message, side: { ...message.side, programs: ownedPrograms } },
    transfers,
    bytes,
  };
}
function collectRecordOwnedTransfers(message: RenderPublicationMessage): ArrayBuffer[] {
  const out: ArrayBuffer[] = [message.record];
  const side = message.side;
  if (side?.drawParameters instanceof OwnedDrawParameterColumns) {
    out.push(side.drawParameters.entities.buffer);
  }
  if (
    side?.debugLines instanceof Float32Array &&
    side.debugLines.buffer instanceof ArrayBuffer &&
    side.debugLines.buffer !== message.record
  ) {
    out.push(side.debugLines.buffer);
  }
  return out;
}
function collectAssetTransfers(
  message: RenderPublicationMessage,
  includeRecord: boolean,
): ArrayBuffer[] {
  const side = message.side;
  const hasAssets =
    side?.assets !== undefined ||
    side?.assetVersions !== undefined ||
    side?.assetPatches !== undefined;
  if (!hasAssets) {
    return includeRecord ? collectRecordOwnedTransfers(message) : [];
  }
  const buffers = new Set<ArrayBuffer>(includeRecord ? collectRecordOwnedTransfers(message) : []);
  for (const row of side.assets ?? EMPTY) collectPublicationBuffers(row.value, buffers);
  for (const row of side.assetVersions ?? EMPTY) {
    if (row.value !== undefined) collectPublicationBuffers(row.value, buffers);
  }
  for (const patch of side.assetPatches ?? EMPTY) {
    collectPublicationBuffers(patch.fields, buffers);
    for (const range of patch.ranges) collectPublicationBuffers(range.bytes, buffers);
  }
  // The record is recycled separately and is never an asset buffer.
  if (!includeRecord) buffers.delete(message.record);
  return [...buffers];
}
export function renderPublicationTiming(message: RenderPublicationMessage): {
  readonly sampleTimeSeconds: number;
  readonly temporalReset: boolean;
} {
  // A malformed record is rejected when the receiver decodes it.
  if (!(message?.record instanceof ArrayBuffer) || message.record.byteLength < HEADER_BYTES)
    return { sampleTimeSeconds: 0, temporalReset: false };
  const header = new Float64Array(message.record, 0, HEADER_WORDS);
  return {
    sampleTimeSeconds: header[SAMPLE_TIME] as number,
    temporalReset: ((header[FLAGS] as number) & TEMPORAL_RESET) !== 0,
  };
}
export interface RenderPublicationCandidate {
  readonly observation?:
    | { phase(name: string): void; count(name: string): void; finish(name: string): void }
    | undefined;
  readonly packet: RenderPublication;
  readonly message: RenderPublicationMessage;
  accept(): void;
  discard(): void;
}
const ENTITY_NULL_RAW_PUB = 0xffffffff;
const pubChainScratch: EntityHandle[] = [];
const pubLocalScratch = new Float32Array(16);
const pubNextScratch = new Float32Array(16);

function mulMat4Into(out: Float32Array, a: Float32Array, b: Float32Array): void {
  for (let col = 0; col < 4; col++) {
    const c = col * 4;
    const [b0, b1, b2, b3] = [b[c] ?? 0, b[c + 1] ?? 0, b[c + 2] ?? 0, b[c + 3] ?? 0];
    for (let r = 0; r < 4; r++) {
      out[c + r] =
        (a[r] ?? 0) * b0 + (a[4 + r] ?? 0) * b1 + (a[8 + r] ?? 0) * b2 + (a[12 + r] ?? 0) * b3;
    }
  }
}

function resolveEntityWorldMatrix(
  world: World,
  entity: EntityHandle,
  gt: { readonly world?: Float32Array | ArrayLike<number> } | undefined,
  t: Readonly<Record<'pos' | 'quat' | 'scale', ArrayLike<number>>> | undefined,
): Float32Array {
  const out = new Float32Array(16);
  if (!t) {
    writePoseMatrixAt(gt, t, out, 0);
    return out;
  }
  const read = world[worldRead];
  pubChainScratch.length = 0;
  let cur: EntityHandle | undefined = entity;
  for (let guard = 0; cur !== undefined && guard < 32; guard++) {
    pubChainScratch.push(cur);
    const pRaw = read.getFieldValue(cur, ChildOf, 'parent');
    if (
      pRaw === undefined ||
      pRaw === ENTITY_NULL_RAW_PUB ||
      !world.hasComponent(pRaw as EntityHandle, Entity)
    ) {
      break;
    }
    cur = pRaw as EntityHandle;
  }
  if (pubChainScratch.length <= 1) {
    writePoseMatrixAt(gt, t, out, 0);
    return out;
  }
  const root = pubChainScratch[pubChainScratch.length - 1] as EntityHandle;
  const rgt = world.get(root, GlobalTransform);
  const rtr = world.get(root, Transform);
  writePoseMatrixAt(rgt.ok ? rgt.value : undefined, rtr.ok ? rtr.value : undefined, out, 0);
  for (let i = pubChainScratch.length - 2; i >= 0; i--) {
    const node = pubChainScratch[i] as EntityHandle;
    const ntrRes = node === entity ? undefined : world.get(node, Transform);
    const ntr = node === entity ? t : ntrRes?.ok ? ntrRes.value : undefined;
    writePoseMatrixAt(undefined, ntr, pubLocalScratch, 0);
    mulMat4Into(pubNextScratch, out, pubLocalScratch);
    out.set(pubNextScratch);
  }
  return out;
}

function extractPublicationCameras(
  world: World,
  activeCam: ReturnType<typeof getActiveCamera>,
): {
  readonly cameras: CameraSnapshot[];
  readonly auxiliaryCameras: CameraSnapshot[];
  readonly cubeCameras: NonNullable<RenderPublicationMetadata['cubeCameras']>;
} {
  const all: CameraSnapshot[] = [];
  const camQ = world.query({
    read: [Camera],
    optional: [Transform, GlobalTransform, CameraView, PlanarReflection],
  });
  if (camQ.ok) {
    camQ.value.forEach((row) => {
      const c = row.get(Camera);
      const t = row.get(Transform);
      const gt = row.get(GlobalTransform);
      const cv = row.get(CameraView);
      const pr = row.get(PlanarReflection);
      const wMat = resolveEntityWorldMatrix(world, row.entity, gt, t);
      const pos: readonly [number, number, number] = [wMat[12] ?? 0, wMat[13] ?? 0, wMat[14] ?? 0];
      const readTarget = (h: unknown): RenderTarget | undefined => {
        if (typeof h !== 'number' || !(h > 0)) return undefined;
        const r = world.sharedRefs.resolve(h as never);
        return r.ok ? (r.value as RenderTarget) : undefined;
      };
      const target = readTarget(c.target);
      const prTarget = pr !== undefined ? readTarget(pr.target) : undefined;
      const snap = {
        entityKey: Number(row.entity),
        projection: c.projection === 1 ? ('orthographic' as const) : ('perspective' as const),
        fov: c.fov,
        near: c.near,
        far: c.far,
        aspect: c.aspect,
        orthoLeft: c.left,
        orthoRight: c.right,
        orthoBottom: c.bottom,
        orthoTop: c.top,
        world: wMat,
        position: pos,
        ...((prTarget ?? target) !== undefined
          ? { target: (prTarget ?? target) as RenderTarget }
          : {}),
        ...(cv !== undefined
          ? {
              view: {
                order: cv.order,
                viewport: [
                  cv.viewport[0] ?? 0,
                  cv.viewport[1] ?? 0,
                  cv.viewport[2] ?? 1,
                  cv.viewport[3] ?? 1,
                ] as const,
                resolutionScale: cv.resolutionScale,
                maxRenderShortSide: cv.maxRenderShortSide,
                updateInterval: cv.updateInterval,
                enabled: cv.enabled,
              },
            }
          : {}),
        ...(pr !== undefined
          ? {
              planarReflection: {
                normal: [pr.normal[0] ?? 0, pr.normal[1] ?? 1, pr.normal[2] ?? 0] as const,
                distance: pr.distance,
                clipBias: pr.clipBias,
              },
            }
          : {}),
      } as unknown as CameraSnapshot;
      all.push(snap);
    });
  }
  const cameras: CameraSnapshot[] = [];
  const auxiliaryCameras: CameraSnapshot[] = [];
  const views: CameraSnapshot[] = [];
  const reqKey = activeCam !== undefined ? Number(activeCam.entity) : undefined;
  let primaryDisplay: CameraSnapshot | undefined;
  for (const c of all) {
    if (c.planarReflection !== undefined) {
      auxiliaryCameras.push(c);
    } else if (c.view !== undefined) {
      views.push(c);
    } else if (c.target !== undefined) {
      auxiliaryCameras.push(c);
    } else if (primaryDisplay === undefined || c.entityKey === reqKey) {
      primaryDisplay = c;
    }
  }
  if (views.length > 0) cameras.push(...views);
  else if (primaryDisplay !== undefined) cameras.push(primaryDisplay);

  const cubeCameras: NonNullable<RenderPublicationMetadata['cubeCameras']>[number][] = [];
  const cubeQ = world.query({ read: [CubeCamera], optional: [Transform, GlobalTransform] });
  if (cubeQ.ok) {
    cubeQ.value.forEach((row) => {
      const cc = row.get(CubeCamera);
      const targetRes =
        typeof cc.target === 'number' && cc.target > 0
          ? world.sharedRefs.resolve(cc.target as never)
          : undefined;
      const target = targetRes?.ok ? (targetRes.value as RenderTarget) : undefined;
      if (target === undefined) return;
      const wMat = resolveEntityWorldMatrix(
        world,
        row.entity,
        row.get(GlobalTransform),
        row.get(Transform),
      );
      cubeCameras.push({
        entityKey: Number(row.entity),
        target,
        position: [wMat[12] ?? 0, wMat[13] ?? 0, wMat[14] ?? 0],
        near: cc.near,
        far: cc.far,
        updateIntent: cc.updateIntent === 1 ? 'once' : 'continuous',
        requestVersion: cc.requestVersion,
        faceBudget: cc.faceBudget,
      } as unknown as NonNullable<RenderPublicationMetadata['cubeCameras']>[number]);
    });
  }
  return { cameras, auxiliaryCameras, cubeCameras };
}

function lookupPublicationVideoSource(
  world: World,
  entity: unknown,
  clip: number,
): HTMLVideoElement | VideoFrame | undefined {
  if (typeof world.hasResource === 'function' && world.hasResource(VIDEO_SOURCE_PROVIDER_KEY)) {
    const direct = world
      .getResource(VIDEO_SOURCE_PROVIDER_KEY)
      .getSource(entity as never, clip as never);
    if (direct !== undefined) return direct;
  }
  const raw = (
    world as unknown as {
      readonly resources?: ReadonlyMap<
        { readonly name?: string },
        { getSource?: (e: unknown, c: unknown) => HTMLVideoElement | VideoFrame | undefined }
      >;
    }
  ).resources;
  if (raw === undefined) return undefined;
  let found: HTMLVideoElement | VideoFrame | undefined;
  for (const [k, v] of raw) {
    if (k?.name === 'VideoSourceProvider' && typeof v?.getSource === 'function') {
      const c = v.getSource(entity, clip);
      if (c !== undefined) found = c;
    }
  }
  return found;
}

function collectMaterialTargetSources(
  mat: Asset | undefined,
  into: Map<string, PublishedRenderTargetSource>,
): void {
  if (mat?.kind !== 'material') return;
  for (const val of Object.values(mat.values ?? {})) {
    if (!val || typeof val !== 'object') continue;
    const src = (val as { readonly source?: unknown }).source;
    if (!isRenderTextureSourceToken(src) || src.source !== 'target') continue;
    const key = renderTextureSourceKey(src);
    if (into.has(key)) continue;
    const binding = resolveRenderTargetMaterialSource(src as RenderTargetTextureSource);
    if (binding === undefined) {
      throw new RenderPublicationError({
        reason: 'shape',
        subject: 'unknown material target source',
      });
    }
    into.set(key, {
      token: src as RenderTargetTextureSource,
      target: binding.target,
      options: {
        aspect: 'color',
        dimension: binding.view.dimension,
        mipLevel: binding.view.mipLevel,
        ...(binding.view.mipChain ? { mipLevels: 'chain' as const } : {}),
      },
    });
  }
}

export function materialReferenceFields(
  assets: AssetRegistry,
  material: MaterialAsset,
): Set<string> {
  const fields = new Set<string>();
  for (const pass of material.passes ?? [])
    for (const name of assets.materialShaderTextureFieldNames(pass.program.module) ?? [])
      fields.add(name);
  for (const parameter of material.parameters ?? []) {
    if (isMaterialTextureParameterType(parameter.type)) fields.add(parameter.name);
    else fields.delete(parameter.name);
  }
  return fields;
}

function publicationVideoClip(
  records: ReturnType<typeof runtimeAssets>,
  val: unknown,
  allowBareHandle: boolean,
): number | undefined {
  const clip =
    typeof val === 'number'
      ? allowBareHandle
        ? val
        : undefined
      : (val as { texture?: unknown }).texture;
  if (typeof clip !== 'number' || !Number.isInteger(clip) || clip <= 0) return undefined;
  const kind = records.kind(clip);
  return kind.ok && kind.value === 'video' ? clip : undefined;
}

function tryCollectCanvasValue(
  val: unknown,
  seenCanvas: Set<string>,
  out: PublishedCanvasFrame[],
): void {
  const tex = (val as { texture?: unknown }).texture;
  const candidate = typeof tex === 'object' && tex !== null ? tex : val;
  const state = candidate as {
    readonly kind?: unknown;
    readonly canvas?: HTMLCanvasElement | OffscreenCanvas;
    readonly version?: number;
    readonly flipY?: boolean;
    readonly lifetime?: { readonly signal: AbortSignal };
  };
  if (
    state?.kind !== 'canvas-texture-source' ||
    state.canvas === undefined ||
    !isRenderTextureSourceToken(candidate)
  ) {
    return;
  }
  const id = renderTextureSourceKey(candidate);
  if (seenCanvas.has(id)) return;
  seenCanvas.add(id);
  const disposed = state.lifetime?.signal.aborted === true;
  const version = state.version ?? 1;
  const hasPixels = !disposed && state.canvas.width > 0 && state.canvas.height > 0;
  out.push({
    id,
    version,
    flipY: state.flipY ?? false,
    disposed,
    ...(hasPixels
      ? { frame: new VideoFrame(state.canvas, { timestamp: version, alpha: 'keep' }) }
      : {}),
  });
}

// Each pass takes its own live snapshot. Feature and media callbacks can
// rebind later rows, even without marking them changed. Keep only one row of
// numeric handles per scan and never expose a borrowed ECS view to a callback.
function copyMaterialSlots(world: World, entity: EntityHandle, slots: number[]) {
  const read = world[worldRead];
  const count = read.copyArray(entity, MeshRenderer, 'materials', slots);
  if (count !== undefined) return count;
  const length = read.getArrayLength(entity, MeshRenderer, 'materials');
  if (length === undefined || length <= slots.length) return undefined;
  slots.length = length;
  return read.copyArray(entity, MeshRenderer, 'materials', slots);
}

function extractPublicationMaterialSources(
  world: World,
  assets: AssetRegistry,
  assetRows: readonly (readonly [number, Asset, number])[],
) {
  const targets = new Map<string, PublishedRenderTargetSource>();
  // New dependencies can introduce target references even without a direct mesh slot.
  for (const [, asset] of assetRows) collectMaterialTargetSources(asset, targets);
  const records = runtimeAssets(assets);
  const canvasFrames: PublishedCanvasFrame[] = [];
  const videoFrames: {
    readonly entity: number;
    readonly clip: number;
    readonly frame: VideoFrame;
  }[] = [];
  const seenCanvas = new Set<string>();
  // Borrow only during this publication. No material body or media frame survives in a cache.
  const materialClips = new Map<number, readonly number[]>();
  function inspectMaterial(handle: number): readonly number[] {
    const asset = records.resolveStoredAsset(handle);
    if (!asset.ok || asset.value.kind !== 'material') return EMPTY;
    collectMaterialTargetSources(asset.value, targets);
    if (typeof VideoFrame === 'undefined') return EMPTY;
    let clips: number[] | undefined;
    let refFields: Set<string> | undefined;
    for (const [fieldName, value] of Object.entries(asset.value.values ?? {})) {
      if (value == null) continue;
      let allowBareHandle = false;
      if (typeof value === 'number') {
        refFields ??= materialReferenceFields(assets, asset.value as MaterialAsset);
        allowBareHandle = refFields.has(fieldName);
      }
      const clip = publicationVideoClip(records, value, allowBareHandle);
      if (clip !== undefined) {
        clips ??= [];
        clips.push(clip);
      }
      tryCollectCanvasValue(value, seenCanvas, canvasFrames);
    }
    return clips ?? EMPTY;
  }
  // Only the clip handles are shared. Two entities can play the same video at different times.
  const seenClips = new Set<number>();
  const slots = [0];
  const renderers = world.query({ read: [MeshRenderer] });
  try {
    if (renderers.ok)
      renderers.value.forEach((row) => {
        if (seenClips.size) seenClips.clear();
        const count = copyMaterialSlots(world, row.entity, slots);
        const materials = count === undefined ? (row.get(MeshRenderer).materials ?? []) : slots;
        const length = count ?? materials.length;
        for (let i = 0; i < length; i++) {
          const handle = materials[i];
          if (typeof handle !== 'number' || handle <= 0) continue;
          let clips = materialClips.get(handle);
          if (clips === undefined) {
            clips = inspectMaterial(handle);
            materialClips.set(handle, clips);
          }
          for (const clip of clips) {
            if (seenClips.has(clip)) continue;
            seenClips.add(clip);
            const src = lookupPublicationVideoSource(world, row.entity, clip);
            if (src !== undefined && videoSourceExtent(src) !== undefined)
              videoFrames.push({ entity: Number(row.entity), clip, frame: new VideoFrame(src) });
          }
        }
      });
    return {
      targetSources: targets.size > 0 ? [...targets.values()] : EMPTY,
      videoFrames: videoFrames.length > 0 ? videoFrames : EMPTY,
      canvasFrames: canvasFrames.length > 0 ? canvasFrames : EMPTY,
    };
  } catch (cause) {
    for (const r of videoFrames) r.frame.close();
    for (const r of canvasFrames) r.frame?.close();
    throw cause;
  }
}

function extractPublicationDebugLines(
  world: World,
  isBaseline: boolean,
  publishedRevision: number,
  publishedActive: boolean,
): {
  readonly payload: Float32Array | undefined;
  readonly nextRevision: number;
  readonly nextActive: boolean;
} {
  const debugLayer = world.hasResource(DebugLines)
    ? world.getResource<DebugLineLayers>(DebugLines)
    : undefined;
  const nextRevision = debugLayer?.revision ?? -1;
  const nextFloats = debugLayer?.floatCount ?? 0;
  const nextActive = nextFloats > 0;
  if (!isBaseline && nextRevision === publishedRevision) {
    return { payload: undefined, nextRevision, nextActive };
  }
  if (nextFloats > 0 && debugLayer !== undefined) {
    const payload = new Float32Array(nextFloats);
    debugLayer.compose(payload);
    return { payload, nextRevision, nextActive };
  }
  if (!isBaseline && publishedActive) {
    return { payload: new Float32Array(0), nextRevision, nextActive: false };
  }
  return { payload: undefined, nextRevision, nextActive: false };
}
function buildPacketMetadataAndTime(
  world: World,
  activeCam: ReturnType<typeof getActiveCamera>,
  timeRes:
    | {
        delta?: number;
        elapsed?: number;
        unscaledDelta?: number;
        unscaledElapsed?: number;
        maxDeltaSeconds?: number;
        scale?: number;
      }
    | undefined,
  sampleTimeSeconds: number,
) {
  const viewId = activeCam?.viewEntity;
  const { cameras, auxiliaryCameras, cubeCameras } = extractPublicationCameras(world, activeCam);
  const lightFunctionAtlasSettings = readLightFunctionAtlasSettings(world);
  const metadata = {
    cameras,
    auxiliaryCameras,
    cubeCameras,
    lightFunctionAtlasSettings,
    ...(activeCam !== undefined
      ? {
          activeCamera: {
            entity: Number(activeCam.entity),
            ...(viewId !== undefined ? { viewEntity: Number(viewId) } : {}),
          },
        }
      : {}),
  } as unknown as RenderPublicationMetadata;
  const time = {
    delta: timeRes?.delta ?? 1 / 60,
    elapsed: timeRes?.elapsed ?? sampleTimeSeconds,
    unscaledDelta: timeRes?.unscaledDelta ?? 1 / 60,
    unscaledElapsed: timeRes?.unscaledElapsed ?? sampleTimeSeconds,
    maxDeltaSeconds: timeRes?.maxDeltaSeconds ?? 0.1,
    scale: timeRes?.scale ?? 1,
  };
  return { metadata, time };
}
export function createRenderPublisher(
  world: World,
  assets: AssetRegistry,
  identity: RenderPublicationIdentity,
  capabilities?: RhiCaps,
  features: readonly RenderFeature<unknown>[] = [],
  targetOwner?: RenderPublicationTargetOwner,
  limits?: Readonly<Record<string, number>>,
  maxInFlight: 2 | 3 | 4 = 2,
  preparedMesh?: (handle: number, revision: number) => boolean,
  _preparingMesh?: (handle: number) => boolean,
  ownsClosedLevelRow?: (entity: number) => boolean,
  initialProgramDemand?: SourceMaterialProgramDemand,
) {
  if (maxInFlight !== 2 && maxInFlight !== 3 && maxInFlight !== 4) {
    throw new RenderPublicationError({ reason: 'shape', subject: 'publication capacity' });
  }
  world.bindAssets(assets).unwrap();
  const releaseTransforms = registerPropagateTransforms(world);
  const assetObserver = assets.observe().unwrap();
  const assetClosure = new PublishedAssetClosure();
  const receivingProjections = new ReceivingMaterialProjections();
  const publishedProjections = new PublishedMaterialProjections();
  const replicaComponents = getRenderWorldComponents();
  const replicaSource = createWorldReplicaSource(world, replicaComponents);
  const editorSrcSym = Symbol.for('forgeax.render.EditorAssistanceSourceInput');
  const builtinEditorAssistanceFeature: RenderFeature<unknown> = Object.freeze({
    identity: 'forgeax.editor-assistance',
    inactiveSourceData: undefined,
    extract: (ctx: {
      readonly world: World;
      readonly referenceAssetVersion?: (v: VersionEntry) => void;
    }) => {
      const st = readEditorAssistance(ctx.world) as unknown as
        | {
            readonly [k: symbol]:
              | (() => Parameters<
                  typeof buildEditorAssistanceSourceFrame<EntityHandle>
                >[0]['input'])
              | undefined;
          }
        | undefined;
      const input = st?.[editorSrcSym]?.();
      if (!input) return ok(undefined);
      const activeCam = getActiveCamera(ctx.world)?.entity as EntityHandle | undefined;
      const frame = buildEditorAssistanceSourceFrame<EntityHandle>({
        input,
        fallbackCam: activeCam,
        sourceIdentity: ctx.world.identity,
        sourceMutationEpoch: readMutationEpoch(ctx.world),
        limits: EDITOR_ASSISTANCE_LIMITS,
        isAlive: (e) => ctx.world.componentsOf(e).ok,
        getChildren: (e) => {
          const ch = ctx.world.get(e, Children);
          return ch.ok ? (Array.from(ch.value.entities) as unknown as readonly EntityHandle[]) : [];
        },
        getEntityAabbAndWorld: (e) => {
          const [mf, gt] = [ctx.world.get(e, MeshFilter), ctx.world.get(e, GlobalTransform)];
          if (!mf.ok || !gt.ok) return undefined;
          const mr = runtimeAssets(ctx.world.assets).resolveAsset(mf.value.assetHandle);
          return mr.ok && mr.value.kind === 'mesh' && mr.value.aabb
            ? { aabb: mr.value.aabb, world: gt.value.world }
            : undefined;
        },
      });
      if (!frame) return ok(undefined);
      const refSet = new Set(
        frame.primitives.flatMap((r) => (r.kind === 'mesh' ? [`${r.mesh}:${r.meshRevision}`] : [])),
      );
      const seen = new Set<string>();
      const meshes = frame.meshes.flatMap((m) => {
        const k = `${m.handle}:${m.revision}`;
        if (!refSet.has(k) || seen.has(k)) return [];
        seen.add(k);
        if (ctx.referenceAssetVersion && m.revision !== undefined && m.value !== undefined) {
          ctx.referenceAssetVersion({ handle: m.handle, revision: m.revision, value: m.value });
          return [{ handle: m.handle, revision: m.revision }];
        }
        return [m];
      });
      return ok(Object.freeze({ ...frame, meshes: Object.freeze(meshes) }));
    },
    plan: () => ok({ work: [] }),
  }) as unknown as RenderFeature<unknown>;
  const mappedFeatures = features.map((f) => (f.source ?? f) as RenderFeature<unknown>);
  const sourceFeatures = mappedFeatures.some((f) => f.identity === 'forgeax.editor-assistance')
    ? mappedFeatures
    : [...mappedFeatures, builtinEditorAssistanceFeature];
  const receiverSession = `${identity.source}:${identity.epoch}`;
  const matCtxShape =
    capabilities === undefined ? undefined : renderMaterialContext(capabilities, limits);
  let revision = 0,
    disposed = false,
    materialProgramDemand = initialProgramDemand;
  let pendingProgramDemand: SourceMaterialProgramDemand | undefined;
  let acceptedMetadata: RenderPublicationMetadata | undefined;
  let publishedDebugLinesRevision = -1;
  let publishedDebugLinesActive = false;
  let acceptedVersions = new Map<string, VersionEntry>();
  let frameDependencies = new Set<number>();
  const publishedPrograms = new Set<string>();
  const flights = new Map<
    number,
    {
      phase: 'accepted' | 'submitted' | 'completed';
      features: readonly {
        readonly identity: string;
        readonly data: unknown;
        readonly failure?: unknown;
      }[];
      owners: readonly RenderFeature<unknown>[];
      receipts: readonly {
        readonly identity: string;
        readonly feedback: unknown;
        readonly submission?: RenderFeatureSubmission | undefined;
      }[];
    }
  >();

  const collectComponentRoots = (): Set<number> => {
    const slots = [0];
    const out = new Set<number>();
    for (const comp of getRenderWorldComponents()) {
      const compTok = (world.components.resolve(comp.name) as typeof comp | undefined) ?? comp;
      const plans = componentDefinition(compTok).plan.fields;
      const assetFields = Object.keys(plans).filter((n) => {
        const p = plans[n];
        return p !== undefined && (p.kind === 'asset' || p.reference === 'asset');
      });
      if (assetFields.length === 0) continue;
      const q = world.query({ read: [compTok] });
      if (!q.ok) continue;
      // Extensions can add asset fields. Only project the exact built-in layouts.
      const filter =
        compTok === MeshFilter && assetFields.length === 1 && assetFields[0] === 'assetHandle';
      const renderer =
        compTok === MeshRenderer && assetFields.length === 1 && assetFields[0] === 'materials';
      q.value.forEach((row) => {
        if (ownsClosedLevelRow?.(Number(row.entity)) === true) return;
        if (filter) {
          const handle = world[worldRead].getFieldValue(row.entity, MeshFilter, 'assetHandle');
          if (handle !== undefined) {
            if (handle > 0) out.add(handle);
            return;
          }
        }
        if (renderer) {
          const count = copyMaterialSlots(world, row.entity, slots);
          if (count !== undefined) {
            for (let i = 0; i < count; i++) {
              const handle = slots[i];
              if (handle !== undefined && handle > 0) out.add(handle);
            }
            return;
          }
        }
        const data = row.get(compTok) as Record<string, unknown>;
        for (const fname of assetFields) {
          const fv = data[fname];
          if (typeof fv === 'number') {
            if (fv > 0) out.add(fv);
          } else if (Array.isArray(fv) || ArrayBuffer.isView(fv)) {
            const arr = fv as unknown as ArrayLike<unknown>;
            for (let i = 0; i < arr.length; i++) {
              const item = arr[i];
              if (typeof item === 'number' && item > 0) out.add(item);
            }
          }
        }
      });
    }
    collectRenderWorldAssetDependencies(world, out);
    expandRootGuidReferences(assets, out);
    return out;
  };

  const extractFeatures = (
    nextRev: number,
    nextVersions: Map<string, VersionEntry>,
    publishProgram: (mod: string | undefined) => void,
    nextDeps: Set<number>,
  ) => {
    const records = runtimeAssets(world.assets);
    const captureAsset = (h: number) => {
      const snap = records.snapshot(h);
      if (!snap.ok) return snap;
      try {
        const revRes = snap.value.version(h),
          valRes = snap.value.read<Asset>(h);
        if (!revRes.ok) return revRes;
        if (!valRes.ok) return valRes;
        return stageFeatureAssetVersion(assets, nextVersions, acceptedVersions, publishProgram, h, {
          revision: revRes.value,
          value: valRes.value,
        });
      } finally {
        snap.value.dispose();
      }
    };
    const rows: {
      identity: string;
      data: unknown;
      failure?: Record<string, unknown>;
      hiddenEntities?: readonly unknown[];
    }[] = [];
    for (const feat of sourceFeatures) {
      if (feat.extract === undefined) {
        rows.push({ identity: feat.identity, data: undefined });
        continue;
      }
      const hidden: unknown[] = [];
      let res: Result<unknown, unknown>;
      try {
        res = feat.extract({
          world,
          frameNumber: nextRev,
          width: 1,
          height: 1,
          views: [{ identity: 'main', render: true, width: 1, height: 1, frame: {} }],
          receiverSession,
          ...(capabilities === undefined
            ? {}
            : {
                caps: capabilities,
                ...(limits === undefined ? {} : { limits }),
                ...matCtxShape,
              }),
          captureSourceAsset: (h: number) => captureAsset(h) as never,
          referenceMaterialProgram: (k: string) => publishProgram(k),
          referenceAssetVersion: (v: VersionEntry) => {
            stageFeatureAssetVersion(
              assets,
              nextVersions,
              acceptedVersions,
              publishProgram,
              v.handle,
              v,
            ).unwrap();
          },
          referenceAsset: (id: string | number, captured: Asset) =>
            resolveCurrentFeatureAsset(assets, id, captured),
          reportHiddenEntity: (r: unknown) => hidden.push(r),
        } as never);
      } catch (cause) {
        res = err(cause);
      }
      if (
        res.ok &&
        hidden.length === 0 &&
        Object.hasOwn(feat, 'inactiveSourceData') &&
        res.value === (feat as { inactiveSourceData?: unknown }).inactiveSourceData
      ) {
        continue;
      }
      rows.push({
        identity: feat.identity,
        data: res.ok ? res.value : undefined,
        ...(res.ok ? {} : { failure: formatFeatureSourceFailure(res.error) }),
        ...(hidden.length === 0 ? {} : { hiddenEntities: hidden }),
      });
      if (res.ok) {
        for (const depId of feat.assetDependencies?.(res.value) ?? []) {
          const h = typeof depId === 'string' ? runtimeAssetReference(assets, depId) : depId;
          if (h === undefined || !assets.validate(h).ok) {
            throw new Error(`Missing feature asset ${String(depId)}`);
          }
          nextDeps.add(Number(h));
        }
      }
    }
    return rows;
  };

  return {
    identity,
    get materialProgramDemand() {
      return pendingProgramDemand ?? materialProgramDemand;
    },
    get materialProgramExpansionPending() {
      return pendingProgramDemand !== undefined;
    },
    requireMaterialPrograms(demand: SourceMaterialProgramDemand | undefined) {
      const cur = pendingProgramDemand ?? materialProgramDemand;
      if (cur === undefined) return false;
      const deferred = cur.deferred || demand?.deferred !== false;
      const ray = cur.ray || demand?.ray !== false;
      const sceneIndex = cur.sceneIndex || demand?.sceneIndex !== false;
      if (deferred !== cur.deferred || ray !== cur.ray || sceneIndex !== cur.sceneIndex) {
        pendingProgramDemand = { deferred, ray, sceneIndex };
      }
      return pendingProgramDemand !== undefined;
    },
    acknowledgePrograms(keys: readonly (string | { readonly key: string })[]) {
      if (disposed) return;
      for (const k of keys) publishedPrograms.add(typeof k === 'string' ? k : k.key);
    },
    unpublishedPrograms: (progs: RenderPublication['programs']) =>
      progs.filter((p) => !publishedPrograms.has(p.key)),
    inspect: () => ({
      revision,
      failed: false,
      members: 0,
      assetCount: assetClosure.size,
      scannedRows: 0,
      inFlight: flights.size > 0,
      inFlightCount: flights.size,
      allocations: 0,
    }),
    prepare(
      sampleTimeSeconds: number,
      temporalReset = false,
      _execution?: { readonly frameId: number; readonly waterMeshViewFacts?: unknown },
    ): Result<RenderPublicationCandidate, RenderPublicationError> {
      if (disposed) {
        return err(new RenderPublicationError({ reason: 'disposed', subject: 'publisher' }));
      }
      if (flights.size >= maxInFlight) {
        return err(new RenderPublicationError({ reason: 'in-flight', subject: 'publisher' }));
      }
      if (pendingProgramDemand !== undefined) {
        materialProgramDemand = pendingProgramDemand;
        pendingProgramDemand = undefined;
      }
      const nextRev = revision + 1;
      const assetBatch = assetObserver.read().unwrap();
      const replicaStage = replicaSource.read();
      const nextVersions = new Map<string, VersionEntry>();
      const pendingPrograms = new Map<string, RenderPublication['programs'][number]>();
      const publishProgram = (mod: string | undefined) => {
        if (
          !mod ||
          mod.startsWith('forgeax::') ||
          publishedPrograms.has(mod) ||
          pendingPrograms.has(mod)
        ) {
          return;
        }
        try {
          const cp = capturePublicationProgram(assets, mod);
          pendingPrograms.set(mod, cp);
          for (const vr of cp.shader.variantReferences ?? []) publishProgram(vr.identifier);
        } catch {
          // ignore unregistered built-in modules
        }
      };
      const nextDeps = collectComponentRoots();
      const featureRows = extractFeatures(nextRev, nextVersions, publishProgram, nextDeps);
      const tx = assetClosure.begin(assets);
      for (const h of nextDeps) if (!frameDependencies.has(h)) tx.acquire(h);
      for (const h of frameDependencies) if (!nextDeps.has(h)) tx.release(h);
      for (const ch of assetBatch.changes)
        if (!ch.removed) tx.update(ch.handle as unknown as number, ch);
      const preparedRows: NonNullable<RenderPublication['preparedAssets']>[number][] = [];
      const assetRows = tx.rows((h, rev) =>
        checkPreparedMeshRow(assets, preparedMesh, h, rev, preparedRows),
      );
      const retired = tx.retired();
      const materialProjections = collectRowMaterialProjections(
        assets,
        receivingProjections,
        matCtxShape?.materialContext,
        assetRows,
        publishProgram,
      );
      const activeCam = getActiveCamera(world),
        sortCfg = getTransparentSortConfig(world);
      const timeRes = world.hasResource(Time) ? world.getResource(Time) : undefined;
      const { metadata, time } = buildPacketMetadataAndTime(
        world,
        activeCam,
        timeRes,
        sampleTimeSeconds,
      );
      const materialSources = extractPublicationMaterialSources(world, assets, assetRows);
      const closeMediaFrames = () => {
        for (const r of materialSources.videoFrames) r.frame.close();
        for (const r of materialSources.canvasFrames) r.frame?.close();
      };
      const publishedTargets = targetOwner?.snapshot() ?? EMPTY;
      const debugLinesSnapshot = extractPublicationDebugLines(
        world,
        revision === 0,
        publishedDebugLinesRevision,
        publishedDebugLinesActive,
      );
      const debugLinesPayload = debugLinesSnapshot.payload;
      const nextDebugRev = debugLinesSnapshot.nextRevision;
      const nextDebugActive = debugLinesSnapshot.nextActive;
      const packet: RenderPublication = {
        ...identity,
        revision: nextRev,
        base: revision,
        baseline: revision === 0,
        temporalReset,
        sampleTimeSeconds,
        time,
        transparentSort: sortCfg,
        upserts: new Uint32Array(0),
        removed: new Uint32Array(0),
        transformEntities: new Uint32Array(0),
        transforms: new Float32Array(0),
        retiredJoints: new Uint32Array(0),
        materials: EMPTY,
        retiredMaterials: EMPTY,
        templates: EMPTY,
        ...(materialSources.canvasFrames.length > 0
          ? { canvasFrames: materialSources.canvasFrames }
          : {}),
        videoFrames: materialSources.videoFrames,
        targets: publishedTargets,
        targetSources: materialSources.targetSources,
        features: featureRows as unknown as RenderPublication['features'],
        surfaceDynamicInputs: EMPTY,
        programs: [...pendingPrograms.values()],
        assets: assetRows.map(([h, val, rev]) =>
          buildPacketAssetRow(
            assets,
            publishedProjections,
            h,
            val,
            rev,
            materialProjections,
            retired,
          ),
        ),
        ...(preparedRows.length === 0 ? {} : { preparedAssets: preparedRows }),
        assetVersions: buildAddedAssetVersions(
          assets,
          nextVersions,
          acceptedVersions,
          preparedMesh,
        ),
        retiredAssetVersions: buildRetiredAssetVersions(acceptedVersions, nextVersions),
        assetPatches: tx.patches(),
        retiredAssets: retired as number[],
        replica: replicaStage.delta,
        ...(debugLinesPayload === undefined ? {} : { debugLines: debugLinesPayload }),
        metadata,
      };
      const message = encodeRenderPublication(
        packet,
        revision === 0 ? undefined : acceptedMetadata,
      );
      let settled = false;
      return ok({
        packet,
        message,
        accept() {
          if (settled || disposed) {
            throw new RenderPublicationError({ reason: 'revision', subject: 'closed candidate' });
          }
          settled = true;
          assetBatch.accept();
          replicaStage.accept();
          tx.commit();
          frameDependencies = nextDeps;
          acceptedVersions = nextVersions;
          publishedProjections.accept(retired, materialProjections);
          for (const pr of pendingPrograms.keys()) publishedPrograms.add(pr);
          revision = nextRev;
          acceptedMetadata = metadata;
          publishedDebugLinesRevision = nextDebugRev;
          publishedDebugLinesActive = nextDebugActive;
          closeMediaFrames();
          flights.set(nextRev, {
            phase: 'accepted',
            features: featureRows,
            owners: sourceFeatures,
            receipts: [],
          });
        },
        discard() {
          if (!settled) closeMediaFrames();
          settled = true;
        },
      });
    },
    acknowledgeFeatures(
      acceptedRevision: number,
      receipts: readonly {
        readonly identity: string;
        readonly feedback: unknown;
        readonly submission?: RenderFeatureSubmission | undefined;
      }[],
    ): Result<void, RenderPublicationError> {
      if (disposed) {
        return err(new RenderPublicationError({ reason: 'disposed', subject: 'publisher' }));
      }
      const flight = flights.get(acceptedRevision);
      if (flight === undefined || flight.phase !== 'accepted') {
        return err(new RenderPublicationError({ reason: 'revision', subject: 'feature ack' }));
      }
      flights.set(acceptedRevision, { ...flight, phase: 'submitted', receipts: [...receipts] });
      for (const r of receipts) {
        const row = flight.features.find((f) => f.identity === r.identity);
        const feat = flight.owners.find((f) => f.identity === r.identity);
        feat?.onSourceFrameSubmitted?.(row?.data, r.feedback as never, r.submission);
      }
      return ok(undefined);
    },
    completeFeatures(
      acceptedRevision: number,
      completion: RenderFeatureCompletion,
      readbacks: FeatureTextureReadbackResult = { ok: true, value: [] },
    ): Result<void, RenderPublicationError> {
      if (disposed) {
        return err(new RenderPublicationError({ reason: 'disposed', subject: 'publisher' }));
      }
      const flight = flights.get(acceptedRevision);
      if (flights.keys().next().value !== acceptedRevision || flight?.phase !== 'submitted') {
        return err(
          new RenderPublicationError({ reason: 'revision', subject: 'feature completion' }),
        );
      }
      if (
        !Number.isSafeInteger(completion.frameId) ||
        completion.frameId < 0 ||
        !Number.isSafeInteger(completion.deviceGeneration) ||
        completion.deviceGeneration < 0 ||
        (completion.graphGeneration !== undefined &&
          (!Number.isSafeInteger(completion.graphGeneration) || completion.graphGeneration < 0))
      ) {
        return err(new RenderPublicationError({ reason: 'shape', subject: 'feature completion' }));
      }
      flights.set(acceptedRevision, { ...flight, phase: 'completed' });
      for (const r of flight.receipts) {
        const row = flight.features.find((f) => f.identity === r.identity);
        const feat = flight.owners.find((f) => f.identity === r.identity);
        feat?.onSourceFrameCompleted?.(
          row?.data,
          completion,
          r.feedback as never,
          r.submission as RenderFeatureSubmission,
          readbacks.ok
            ? { ok: true, value: readbacks.value.filter((o) => o.featureIdentity === r.identity) }
            : readbacks,
        );
      }
      return ok(undefined);
    },
    trimStorage(): void {},
    recycle(
      acceptedRevision: number,
      buffers: readonly ArrayBuffer[],
    ): Result<void, RenderPublicationError> {
      if (disposed) {
        return err(new RenderPublicationError({ reason: 'disposed', subject: 'publisher' }));
      }
      if (flights.keys().next().value !== acceptedRevision) {
        return err(new RenderPublicationError({ reason: 'revision', subject: 'returned storage' }));
      }
      if (buffers.length !== 1 || !(buffers[0] instanceof ArrayBuffer)) {
        return err(new RenderPublicationError({ reason: 'shape', subject: 'returned storage' }));
      }
      flights.delete(acceptedRevision);
      return ok(undefined);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      releaseTransforms();
      assetObserver.dispose();
      assetClosure.clear();
      acceptedVersions.clear();
      publishedProjections.clear();
      frameDependencies.clear();
      flights.clear();
      acceptedMetadata = undefined;
    },
  };
}

export function trimToPackedRows(
  mesh: MeshAsset,
  copyData: <T extends ArrayBufferView>(view: T) => T,
): MeshAsset {
  return {
    ...mesh,
    vertices: copyData(mesh.vertices),
    ...(mesh.indices === undefined ? {} : { indices: copyData(mesh.indices) }),
    ...(mesh.aabb === undefined ? {} : { aabb: copyData(mesh.aabb) }),
    // Drop channel data, not the schema needed to interpret the transferred rows.
    attributeStorage: mesh.attributeStorage ?? 'interleaved',
    attributes: meshAttributeLayout(mesh.attributes),
  };
}
