// `RenderPublicationMessage` receiver for `createKernelCompatRenderer.draw({ publication })`.
// Holds a replica World of the source's render components and the received assets, so a
// publication frame runs the same `KernelRenderHost` frontend as an attached World frame.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import type { WorldReplica } from '@forgeax/engine-ecs/replica';
import {
  type InstallReceivedWorldSystems,
  MeshFilter,
  type ReceivedWorldSystems,
  type RenderError,
  type RenderSceneBounds,
  type RenderTarget,
  type RenderTargetTextureSource,
} from '@forgeax/engine-render';
import {
  type AssetDecoderContributionRef,
  err,
  type MeshAsset,
  ok,
  type Result,
} from '@forgeax/engine-types';
import { installAssetDecoderContributions } from './install-asset-decoders';
import { computeEntityWorldBounds } from './kernel-compat-surface-helpers';
import {
  applyReceivedScene,
  bindReceivedCameraTargets,
  clearReceivedCameraTargets,
  createReceivedAssetTable,
  createReceivedCameraTargets,
  createReceivedReplica,
  decodeRenderPublication,
  type ReceivedAssetTable,
} from './publication/index';
import type { RenderPublication, RenderPublicationMessage } from './publication/record';

type RenderPublicationMetadata = RenderPublication['metadata'];

type SyncPublishedTargets = (
  targets: RenderPublication['targets'],
  targetSources: RenderPublication['targetSources'],
) => Result<
  {
    readonly targets: ReadonlyMap<RenderTarget, RenderTarget>;
    readonly targetSources: ReadonlyMap<string, RenderTargetTextureSource>;
  },
  RenderError
>;

export class KernelCompatPublicationReceiver {
  private readonly assets: AssetRegistry;
  private readonly world: World;
  private readonly worldSystems: readonly ReceivedWorldSystems[];
  private readonly replica: WorldReplica;
  private readonly received: ReceivedAssetTable;
  private readonly cameraTargets = createReceivedCameraTargets();
  private acceptedMetadata: RenderPublicationMetadata | undefined;
  private lastIdentity: { readonly source: string; readonly epoch: number } | undefined;
  private lastPacket: RenderPublication | undefined;
  private readonly onCanvasFrames:
    | ((frames: RenderPublication['canvasFrames']) => void)
    | undefined;
  private readonly syncPublishedTargets: SyncPublishedTargets | undefined;
  private publishedTargetSources: ReadonlyMap<string, RenderTargetTextureSource> = new Map();
  private lastEditorAssistance: unknown;

  constructor(options?: {
    readonly resolvePreparedMesh?:
      | ((handle: number, revision: number) => MeshAsset | undefined)
      | undefined;
    readonly onPreparedMeshAdopted?: ((handle: number, revision: number) => void) | undefined;
    readonly shaderRegistry?: AssetRegistry['shaderRegistry'];
    readonly onCanvasFrames?: ((frames: RenderPublication['canvasFrames']) => void) | undefined;
    readonly syncPublishedTargets?: SyncPublishedTargets | undefined;
    readonly worldSystems?: readonly InstallReceivedWorldSystems[] | undefined;
    /** Explicit decoder subset; when omitted, does not silently reinstall default decoders. */
    readonly assetDecoderContributions?: readonly AssetDecoderContributionRef[] | undefined;
  }) {
    this.assets = new AssetRegistry(
      options?.shaderRegistry === undefined ? {} : { shaderRegistry: options.shaderRegistry },
    );
    if (options?.assetDecoderContributions !== undefined) {
      installAssetDecoderContributions(this.assets, options.assetDecoderContributions);
    }
    this.received = createReceivedAssetTable({
      assets: this.assets,
      targetSource: (key) => this.publishedTargetSources.get(key),
      preparedMesh: options?.resolvePreparedMesh,
      onPreparedMeshAdopted: options?.onPreparedMeshAdopted,
    });
    this.onCanvasFrames = options?.onCanvasFrames;
    this.syncPublishedTargets = options?.syncPublishedTargets;
    this.world = new World({ assets: this.assets });
    // Rows these systems own arrive by replication; each reconciles after an applied packet.
    this.worldSystems = (options?.worldSystems ?? []).map((install) =>
      install(this.world, this.assets),
    );
    this.replica = createReceivedReplica(
      this.world,
      this.cameraTargets,
      (handle) => this.received.handles.get(handle) as number | undefined,
    );
  }

  private syncTargets(packet: RenderPublication): Result<void, RenderError> {
    if (this.syncPublishedTargets === undefined) {
      clearReceivedCameraTargets(this.cameraTargets);
      return ok(undefined);
    }
    const hasExisting =
      this.publishedTargetSources.size > 0 ||
      this.cameraTargets.camera.size > 0 ||
      this.cameraTargets.planarReflection.size > 0 ||
      this.cameraTargets.cubeCamera.size > 0;
    if (packet.targets.length === 0 && packet.targetSources.length === 0 && !hasExisting) {
      return ok(undefined);
    }
    const prevSources = this.publishedTargetSources;
    const synced = this.syncPublishedTargets(packet.targets, packet.targetSources);
    if (!synced.ok) return err(synced.error);
    const targetMap = synced.value.targets;
    this.publishedTargetSources = synced.value.targetSources;
    bindReceivedCameraTargets(this.cameraTargets, packet, (published) => targetMap.get(published));
    let sourcesChanged = prevSources.size !== this.publishedTargetSources.size;
    if (!sourcesChanged) {
      for (const [k, v] of this.publishedTargetSources) {
        if (prevSources.get(k) !== v) {
          sourcesChanged = true;
          break;
        }
      }
    }
    if (sourcesChanged) this.received.rebindTargetMaterials();
    return ok(undefined);
  }

  hasPublishedEntity(entityKey: number): boolean {
    return this.replica.entity(entityKey) !== undefined;
  }

  lastAcceptedPacket(): RenderPublication | undefined {
    return this.lastPacket;
  }

  bounds(
    identity: { readonly source: string; readonly epoch: number },
    entityKey: number,
  ): RenderSceneBounds | undefined {
    if (
      this.lastIdentity === undefined ||
      this.lastIdentity.source !== identity.source ||
      this.lastIdentity.epoch !== identity.epoch
    ) {
      return undefined;
    }
    const entity = this.replica.entity(entityKey);
    return entity === undefined
      ? undefined
      : computeEntityWorldBounds(this.world, entity, this.assets);
  }

  /** Source mesh handle of every published entity that holds a mesh, by source entity. */
  drawnEntityMeshes(): ReadonlyMap<number, number> {
    const out = new Map<number, number>();
    this.replica.forEach((source, entity) => {
      if (!this.world.hasComponent(entity, MeshFilter)) return;
      const filter = this.world.get(entity, MeshFilter);
      if (!filter.ok) return;
      out.set(source, this.received.sourceOf(filter.value.assetHandle as number) ?? 0);
    });
    return out;
  }

  resolveCameraEntityKey = (entity: EntityHandle): number => {
    return this.replica.source(entity) ?? Number(entity);
  };

  getEditorAssistance(): unknown {
    return this.lastEditorAssistance;
  }

  resolvePublishedMesh = (handle: number, revision?: number): MeshAsset | undefined =>
    this.received.mesh(handle, revision);

  accept(message: RenderPublicationMessage): Result<World, RenderError> {
    const decoded = decodeRenderPublication(message, this.acceptedMetadata);
    if (!decoded.ok) return err(decoded.error as unknown as RenderError);
    const packet = decoded.value;
    this.acceptedMetadata = packet.metadata;
    this.lastIdentity = { source: packet.source, epoch: packet.epoch };
    this.lastPacket = packet;
    const targetsSynced = this.syncTargets(packet);
    if (!targetsSynced.ok) return targetsSynced;
    const assetsSynced = this.received.accept(packet);
    if (!assetsSynced.ok) return err(assetsSynced.error as unknown as RenderError);
    if (packet.canvasFrames !== undefined && packet.canvasFrames.length > 0) {
      this.onCanvasFrames?.(packet.canvasFrames);
    }
    const applied = applyReceivedScene(this.world, this.replica, packet, () =>
      this.received.takeMappingChange(),
    );
    if (!applied.ok) return err(applied.error as unknown as RenderError);
    for (const systems of this.worldSystems) systems.reconcile();
    const editor = packet.features.find((row) => row.identity === 'forgeax.editor-assistance');
    this.lastEditorAssistance =
      editor !== undefined && editor.failure === undefined ? editor.data : undefined;
    return ok(this.world);
  }

  dispose(): void {
    for (const systems of this.worldSystems) void systems.dispose();
    this.replica.clear();
    this.received.dispose();
    this.publishedTargetSources = new Map();
    clearReceivedCameraTargets(this.cameraTargets);
    this.lastEditorAssistance = undefined;
    this.acceptedMetadata = undefined;
    this.lastIdentity = undefined;
    this.lastPacket = undefined;
    this.assets.dispose();
  }
}
