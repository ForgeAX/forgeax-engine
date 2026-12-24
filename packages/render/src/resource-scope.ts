import type { MaterialRenderProjection } from '@forgeax/engine-assets-runtime';
import { VIDEO_SOURCE_PROVIDER_KEY } from '@forgeax/engine-assets-runtime';
import type { AssetReader } from '@forgeax/engine-assets-runtime/internal';
import {
  runtimeAssetReference,
  runtimeAssetRegistry,
  runtimeAssetSource,
  runtimeAssets,
} from '@forgeax/engine-assets-runtime/internal';
import { type EntityHandle, Time, type TimeResource, type World } from '@forgeax/engine-ecs';
import { readComponentMutationEpoch } from '@forgeax/engine-ecs/projection';
import { worldRead } from '@forgeax/engine-ecs/world-read';
import {
  type PreparedPublishedMeshResidency as KPreparedPublishedMeshResidency,
  type PublishedRenderFrameInput as KPublishedRenderFrameInput,
  type PublishedCanvasFrame,
  PublishedHostExtrasStore,
  type PublishedMeshPreparation,
  type PublishedMeshPreparationOptions,
  type PublishedMeshTransferReservation,
  type ReceivedCanvasFrame,
  RenderPublicationError,
  type RenderPublicationFailure,
  type RenderPublicationIdentity,
  type RenderSceneBounds,
} from '@forgeax/engine-render-kernel';
import {
  type Asset,
  AssetError,
  type AssetHandle,
  err,
  type MaterialAsset,
} from '@forgeax/engine-types';
import { MESH_DRAW_PARAMETER_FLOATS, MeshDrawParameters } from './components/index';
import type { FrameReceipt, RenderFrameInput } from './render-contract';
import { getTransparentSortConfig, type TransparentSortConfig } from './systems/active-camera';

export type PreparedPublishedMeshResidency = KPreparedPublishedMeshResidency<FrameReceipt>;
export type PublishedRenderFrameInput<
  TPublication extends RenderPublicationIdentity & {
    readonly revision: number;
    readonly record: ArrayBuffer;
  } = RenderPublicationIdentity & {
    readonly revision: number;
    readonly record: ArrayBuffer;
    // biome-ignore lint/suspicious/noExplicitAny: decoupled split-worker publication side payload
    readonly side?: any;
  },
> = KPublishedRenderFrameInput<TPublication, RenderFrameInput['geometryLane']>;
export {
  type PublishedCanvasFrame,
  PublishedHostExtrasStore,
  type PublishedMeshPreparation,
  type PublishedMeshPreparationOptions,
  type PublishedMeshTransferReservation,
  type ReceivedCanvasFrame,
  RenderPublicationError,
  type RenderPublicationFailure,
  type RenderPublicationIdentity,
  type RenderSceneBounds,
};

export function drawParameterComponent(world: World): typeof MeshDrawParameters | undefined {
  const c = world.components.resolve(MeshDrawParameters.name) as
    | typeof MeshDrawParameters
    | undefined;
  return c === undefined || readComponentMutationEpoch(world, c) === 0 ? undefined : c;
}
const PARAMETER_FIELDS = ['x', 'y', 'z', 'w', 'extraX', 'extraY', 'extraZ', 'extraW'] as const;
export function readDrawParameters(
  world: World,
  component: typeof MeshDrawParameters,
  entity: EntityHandle,
  into?: number[],
): readonly number[] | undefined {
  const read = world[worldRead].getFieldValue;
  const first = read(entity, component, 'x');
  if (first === undefined) return undefined;
  const values = into ?? new Array<number>(MESH_DRAW_PARAMETER_FLOATS);
  if (values.length > MESH_DRAW_PARAMETER_FLOATS) values.length = MESH_DRAW_PARAMETER_FLOATS;
  values[0] = first;
  for (let i = 1; i < PARAMETER_FIELDS.length; i++)
    values[i] =
      read(entity, component, PARAMETER_FIELDS[i] as (typeof PARAMETER_FIELDS)[number]) ?? 0;
  return values;
}
export interface RenderResourceScope extends AssetReader {
  readonly world?: World;
  readonly revision?: number;
  readonly drawParameters?:
    | ((entity: number, into?: number[]) => readonly number[] | undefined)
    | undefined;
  assetRevision(handle: number): number | undefined;
  resolveMaterialTemplate?(
    handle: number,
    revision: number,
  ): { readonly asset: MaterialAsset; readonly projection: MaterialRenderProjection } | undefined;
  readonly time: TimeResource;
  readonly transparentSort: TransparentSortConfig;
  lookupAsset<T extends Asset>(guid: string): T | undefined;
  canvasFrame?(id: string): ReceivedCanvasFrame | undefined;
  videoFrame(entity: number, clip: number): HTMLVideoElement | VideoFrame | undefined;
  handleForGuid(guid: string): number | undefined;
  sourceForAsset(
    handle: number,
  ): { readonly guid: string; readonly sourceKey?: string } | undefined;
}
const worldResources = new WeakMap<World, RenderResourceScope>();
export function worldRenderResources(world: World): RenderResourceScope {
  let view = worldResources.get(world);
  if (view !== undefined) return view;
  const owner = world.assets;
  const records = owner === undefined ? undefined : runtimeAssets(owner);
  const readParameters = (entity: number, into?: number[]) => {
    const c = drawParameterComponent(world);
    return c === undefined ? undefined : readDrawParameters(world, c, entity as EntityHandle, into);
  };
  view = {
    identity: world.identity,
    world,
    get drawParameters() {
      return drawParameterComponent(world) === undefined ? undefined : readParameters;
    },
    resolveAsset: (handle, revision) =>
      records === undefined
        ? err(
            new AssetError({
              code: 'asset-reference-invalid',
              expected: 'an installed asset owner',
              hint: 'create the World with the asset owner before binding asset fields',
            }),
          )
        : records.resolveStoredAsset(handle, revision),
    assetRevision: (handle) => records?.revisionOf(handle),
    get time() {
      return world.getResource(Time);
    },
    get transparentSort() {
      return getTransparentSortConfig(world);
    },
    handleForGuid: (guid) => (owner === undefined ? undefined : runtimeAssetReference(owner, guid)),
    sourceForAsset: (handle) => {
      const guid = owner === undefined ? undefined : runtimeAssetSource(owner, handle);
      if (guid === undefined || owner === undefined) return undefined;
      const sourceKey = runtimeAssetRegistry(owner).sourceKeyOf(guid);
      return { guid, ...(sourceKey === undefined ? {} : { sourceKey }) };
    },
    lookupAsset: <T extends Asset>(guid: string) => {
      const handle = owner === undefined ? undefined : runtimeAssetReference(owner, guid);
      const value = handle === undefined ? undefined : records?.resolveStoredAsset<T>(handle);
      return value?.ok ? value.value : undefined;
    },
    videoFrame: (entity, clip) =>
      world.hasResource(VIDEO_SOURCE_PROVIDER_KEY)
        ? world
            .getResource(VIDEO_SOURCE_PROVIDER_KEY)
            .getSource(entity as EntityHandle, clip as AssetHandle<'video'>)
        : undefined,
  };
  worldResources.set(world, view);
  return view;
}
