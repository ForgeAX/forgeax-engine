// `RenderPublicationMessage` receiver for `createKernelCompatRenderer.draw({ publication })`.
// Holds a replica World of the source's render components and the received assets, so a
// publication frame runs the same `KernelRenderHost` frontend as an attached World frame.

import {
  AssetRegistry,
  defineAssetKind,
  type MaterialRenderProjection,
} from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import { createWorldReplica, type WorldReplica } from '@forgeax/engine-ecs/replica';
import {
  Camera,
  CubeCamera,
  MeshFilter,
  PlanarReflection,
  type RenderError,
  RenderPublicationError,
  type RenderPublicationMessage,
  type RenderSceneBounds,
  type RenderTarget,
  type RenderTargetTextureSource,
  setLightFunctionAtlasSettings,
} from '@forgeax/engine-render';
import { TransparentSort } from '@forgeax/engine-render/authoring';
import {
  applyReceivedActiveCamera,
  applyReceivedAssetPatch,
  decodeRenderPublication,
  installPublicationPrograms,
  RENDER_WORLD_COMPONENTS,
  type RenderPublication,
  receivedAssetRank,
  remapReceivedAsset,
  samplesReceivedTarget,
} from '@forgeax/engine-render/internal';
import {
  type Asset,
  type AssetHandle,
  err,
  isBuiltinAssetKind,
  type MeshAsset,
  ok,
  type Result,
} from '@forgeax/engine-types';
import { installDefaultAssetDecoders } from './asset-contributions';
import { computeEntityWorldBounds } from './kernel-compat-surface-helpers';
import { installWaterRenderWorld, type WaterRenderWorld } from './water-render-world';

type RenderPublicationMetadata = RenderPublication['metadata'];

/** A registry origin written for a received asset; `received` tells it from a loaded one. */
interface ReceivedAssetOrigin {
  readonly guid: string;
  readonly kind: string;
  readonly revision: number;
  readonly source: undefined;
  readonly publication: undefined;
  readonly contentKey: undefined;
  readonly received?: boolean;
}

function shapeError(subject: string): RenderError {
  return new RenderPublicationError({ reason: 'shape', subject }) as unknown as RenderError;
}

export class KernelCompatPublicationReceiver {
  private readonly assets: AssetRegistry;
  private readonly world: World;
  private readonly waterWorld: WaterRenderWorld;
  private readonly replica: WorldReplica;
  private readonly runtimeSources: Map<string, AssetHandle> | undefined;
  private readonly runtimeOrigins: Map<number, ReceivedAssetOrigin> | undefined;
  private acceptedMetadata: RenderPublicationMetadata | undefined;
  private lastIdentity: { readonly source: string; readonly epoch: number } | undefined;
  private lastPacket: RenderPublication | undefined;
  private readonly resolvePreparedMesh:
    | ((handle: number, revision: number) => MeshAsset | undefined)
    | undefined;
  private readonly onPreparedMeshAdopted: ((handle: number, revision: number) => void) | undefined;
  private readonly onCanvasFrames:
    | ((frames: RenderPublication['canvasFrames']) => void)
    | undefined;
  private readonly syncPublishedTargets:
    | ((
        targets: RenderPublication['targets'],
        targetSources: RenderPublication['targetSources'],
      ) => Result<
        {
          readonly targets: ReadonlyMap<RenderTarget, RenderTarget>;
          readonly targetSources: ReadonlyMap<string, RenderTargetTextureSource>;
        },
        RenderError
      >)
    | undefined;
  private readonly sourceAssets = new Map<number, AssetHandle>();
  private readonly sourceOfLocal = new Map<number, number>();
  private readonly sourceValues = new Map<number, Asset>();
  private readonly sourceAssetGuids = new Map<number, string>();
  private readonly guidToLocal = new Map<string, AssetHandle>();
  /** The program contract accepted for each source material; a row that omits it keeps it. */
  private readonly sourceMaterialProjections = new Map<number, MaterialRenderProjection>();
  /** Published asset versions an editor-assistance frame may still name, by `handle:revision`. */
  private readonly versionedAssets = new Map<string, Asset>();
  private publishedTargetSources: ReadonlyMap<string, RenderTargetTextureSource> = new Map();
  private readonly cameraTargets = new Map<number, RenderTarget>();
  private readonly planarReflectionTargets = new Map<number, RenderTarget>();
  private readonly cubeCameraTargets = new Map<number, RenderTarget>();
  /** Received materials that sample a target, as published, to bind again when a target changes. */
  private readonly targetMaterials = new Map<number, Asset>();
  private lastEditorAssistance: unknown;
  private assetMappingChanged = false;

  constructor(options?: {
    readonly resolvePreparedMesh?:
      | ((handle: number, revision: number) => MeshAsset | undefined)
      | undefined;
    readonly onPreparedMeshAdopted?: ((handle: number, revision: number) => void) | undefined;
    readonly shaderRegistry?: AssetRegistry['shaderRegistry'];
    readonly onCanvasFrames?: ((frames: RenderPublication['canvasFrames']) => void) | undefined;
    readonly syncPublishedTargets?:
      | ((
          targets: RenderPublication['targets'],
          targetSources: RenderPublication['targetSources'],
        ) => Result<
          {
            readonly targets: ReadonlyMap<RenderTarget, RenderTarget>;
            readonly targetSources: ReadonlyMap<string, RenderTargetTextureSource>;
          },
          RenderError
        >)
      | undefined;
  }) {
    this.assets = new AssetRegistry(
      options?.shaderRegistry === undefined ? {} : { shaderRegistry: options.shaderRegistry },
    );
    installDefaultAssetDecoders(this.assets);
    const findByGuidHost = this.assets as unknown as {
      findByGuid?: (guid: string) => AssetHandle | undefined;
      resolveSourceHandle?: (sourceHandle: number) => AssetHandle | undefined;
      resolveSourceAsset?: (sourceHandle: number, revision?: number) => Result<unknown, unknown>;
    };
    const prevFindByGuid = findByGuidHost.findByGuid?.bind(this.assets);
    findByGuidHost.findByGuid = (guid: string) =>
      this.guidToLocal.get(guid.toLowerCase()) ?? prevFindByGuid?.(guid);
    findByGuidHost.resolveSourceHandle = (sourceHandle: number) =>
      this.sourceAssets.get(sourceHandle);
    findByGuidHost.resolveSourceAsset = (sourceHandle: number, revision?: number) => {
      if (revision !== undefined) {
        const ver = this.versionedAssets.get(`${sourceHandle}:${revision}`);
        if (ver !== undefined) return ok(ver);
      }
      const local = this.sourceAssets.get(sourceHandle);
      if (local !== undefined) {
        const readRes = this.assets.read(local);
        if (readRes.ok) return readRes;
      }
      const raw = this.sourceValues.get(sourceHandle);
      if (raw !== undefined) return ok(raw);
      return this.assets.read(sourceHandle as AssetHandle);
    };
    const runtimeRecord = (
      globalThis as unknown as Record<
        symbol,
        | WeakMap<
            object,
            {
              readonly sources?: Map<string, AssetHandle>;
              readonly origins?: Map<number, ReceivedAssetOrigin>;
            }
          >
        | undefined
      >
    )[Symbol.for('forgeax.assets.runtime-records')]?.get(this.assets);
    this.runtimeSources = runtimeRecord?.sources;
    this.runtimeOrigins = runtimeRecord?.origins;
    this.resolvePreparedMesh = options?.resolvePreparedMesh;
    this.onPreparedMeshAdopted = options?.onPreparedMeshAdopted;
    this.onCanvasFrames = options?.onCanvasFrames;
    this.syncPublishedTargets = options?.syncPublishedTargets;
    this.world = new World({ assets: this.assets });
    // Authored water rows arrive by replication; this World reconciles its own water system.
    this.waterWorld = installWaterRenderWorld(this.world, this.assets);
    this.replica = createWorldReplica(this.world, RENDER_WORLD_COMPONENTS, {
      remapAsset: (handle) => (this.sourceAssets.get(handle) as number | undefined) ?? 0,
      bindLocal: (component, source) => {
        let target: RenderTarget | undefined;
        if (component === (Camera as unknown)) target = this.cameraTargets.get(source);
        else if (component === (PlanarReflection as unknown)) {
          target = this.planarReflectionTargets.get(source);
        } else if (component === (CubeCamera as unknown)) {
          target = this.cubeCameraTargets.get(source);
        }
        return target === undefined
          ? undefined
          : { target: this.world.internSharedRef('RenderTarget', target) };
      },
    });
  }

  private readonly localTargetSource = (key: string): unknown =>
    this.publishedTargetSources.get(key);

  private forgetSourceGuid(sourceHandle: number, local: AssetHandle | undefined): void {
    const guid = this.sourceAssetGuids.get(sourceHandle)?.toLowerCase();
    this.sourceAssetGuids.delete(sourceHandle);
    if (guid === undefined || local === undefined) return;
    if (this.runtimeSources?.get(guid) === local) this.runtimeSources.delete(guid);
    if (this.runtimeOrigins?.get(local as number)?.received === true) {
      this.runtimeOrigins.delete(local as number);
    }
    if (this.guidToLocal.get(guid) === local) this.guidToLocal.delete(guid);
  }

  private acceptMaterialProjection(row: RenderPublication['assets'][number]): void {
    const holder = row.materialProjectionSource;
    const projection =
      holder === undefined ? row.materialProjection : this.sourceMaterialProjections.get(holder);
    if (projection === undefined && holder === undefined) return;
    if (projection == null) this.sourceMaterialProjections.delete(row.handle);
    else this.sourceMaterialProjections.set(row.handle, projection);
  }

  private forgetLocal(sourceHandle: number): void {
    this.sourceMaterialProjections.delete(sourceHandle);
    this.targetMaterials.delete(sourceHandle);
    const local = this.sourceAssets.get(sourceHandle);
    if (local !== undefined) {
      this.assets.release(local);
      this.sourceAssets.delete(sourceHandle);
      this.sourceOfLocal.delete(local as number);
    }
    this.forgetSourceGuid(sourceHandle, local);
    if (local !== undefined) {
      for (const [guid, handle] of this.guidToLocal) {
        if (handle === local) this.guidToLocal.delete(guid);
      }
    }
  }

  private createReceivedAsset(value: Asset): AssetHandle | undefined {
    // A kind contributed by a decoder is created through its kind token.
    const kind = (value as { readonly kind?: unknown }).kind;
    const created =
      typeof kind === 'string' && !isBuiltinAssetKind(kind)
        ? this.assets.create(defineAssetKind(kind), value)
        : this.assets.create(value as never);
    return created.ok ? created.value : undefined;
  }

  private upsertSourceRow(sourceHandle: number, rawValue: Asset, guid?: string): void {
    const value = remapReceivedAsset(
      this.assets,
      rawValue,
      this.sourceAssets,
      this.localTargetSource,
    );
    if (samplesReceivedTarget(rawValue)) this.targetMaterials.set(sourceHandle, rawValue);
    else this.targetMaterials.delete(sourceHandle);
    // The registry reads a material's program contract from the payload it is given.
    const projection = this.sourceMaterialProjections.get(sourceHandle);
    if (projection !== undefined && (value as { readonly kind?: string }).kind === 'material') {
      this.assets.bindReceivedMaterialTemplate(projection);
      this.assets.materialPayloadProjections.set(value, projection);
    }
    this.sourceValues.set(sourceHandle, rawValue);
    const existingLocal = this.sourceAssets.get(sourceHandle);
    let local: AssetHandle | undefined;
    if (existingLocal !== undefined) {
      // A generated texture keeps the resource this side already baked for it.
      if ((value as { readonly kind?: string }).kind === 'gpu-texture') local = existingLocal;
      else if (this.assets.replace(existingLocal, value as never).ok) local = existingLocal;
      else this.forgetLocal(sourceHandle);
    }
    if (local === undefined) {
      local = this.createReceivedAsset(value);
      if (local !== undefined) {
        this.sourceAssets.set(sourceHandle, local);
        this.sourceOfLocal.set(local as number, sourceHandle);
        this.assetMappingChanged = true;
      }
    }
    const effectiveGuid = guid ?? this.sourceAssetGuids.get(sourceHandle);
    if (effectiveGuid !== undefined && effectiveGuid.length > 0) {
      this.sourceAssetGuids.set(sourceHandle, effectiveGuid);
      if (local !== undefined) {
        const lower = effectiveGuid.toLowerCase();
        this.guidToLocal.set(lower, local);
        this.runtimeSources?.set(lower, local);
        const origin = this.runtimeOrigins?.get(local as number);
        if (
          this.runtimeOrigins !== undefined &&
          (origin === undefined || origin.received === true)
        ) {
          this.runtimeOrigins.set(local as number, {
            guid: lower,
            kind: (value as { readonly kind: string }).kind,
            revision: 0,
            source: undefined,
            publication: undefined,
            contentKey: undefined,
            received: true,
          });
        }
      }
    }
  }

  private syncTargets(packet: RenderPublication): Result<void, RenderError> {
    if (this.syncPublishedTargets === undefined) {
      this.cameraTargets.clear();
      this.planarReflectionTargets.clear();
      this.cubeCameraTargets.clear();
      return ok(undefined);
    }
    const hasExisting =
      this.publishedTargetSources.size > 0 ||
      this.cameraTargets.size > 0 ||
      this.planarReflectionTargets.size > 0 ||
      this.cubeCameraTargets.size > 0;
    if (packet.targets.length === 0 && packet.targetSources.length === 0 && !hasExisting) {
      return ok(undefined);
    }
    const prevSources = this.publishedTargetSources;
    const synced = this.syncPublishedTargets(packet.targets, packet.targetSources);
    if (!synced.ok) return err(synced.error);
    const targetMap = synced.value.targets;
    this.publishedTargetSources = synced.value.targetSources;
    const authoritativeTargets = packet.targets.length > 0 || packet.baseline;
    if (authoritativeTargets) {
      this.cameraTargets.clear();
      this.planarReflectionTargets.clear();
      this.cubeCameraTargets.clear();
    }
    for (const camera of [
      ...packet.metadata.cameras,
      ...(packet.metadata.auxiliaryCameras ?? []),
    ]) {
      const key = camera.entityKey;
      if (key === undefined) continue;
      const targetMapByRole =
        camera.planarReflection !== undefined ? this.planarReflectionTargets : this.cameraTargets;
      const target = camera.target === undefined ? undefined : targetMap.get(camera.target);
      if (camera.target === undefined) targetMapByRole.delete(key);
      else if (target !== undefined) targetMapByRole.set(key, target);
    }
    for (const cube of packet.metadata.cubeCameras ?? []) {
      const key = cube.entityKey;
      if (key === undefined) continue;
      const target = targetMap.get(cube.target);
      if (target !== undefined) this.cubeCameraTargets.set(key, target);
    }
    let sourcesChanged = prevSources.size !== this.publishedTargetSources.size;
    if (!sourcesChanged) {
      for (const [k, v] of this.publishedTargetSources) {
        if (prevSources.get(k) !== v) {
          sourcesChanged = true;
          break;
        }
      }
    }
    if (sourcesChanged && this.targetMaterials.size > 0) {
      for (const [handle, value] of [...this.targetMaterials]) {
        this.upsertSourceRow(handle, value);
      }
    }
    return ok(undefined);
  }

  private syncAssets(packet: RenderPublication): Result<void, RenderError> {
    for (const retired of packet.retiredAssets) {
      this.forgetLocal(retired);
      this.sourceValues.delete(retired);
    }
    for (const retired of packet.retiredAssetVersions ?? []) {
      this.versionedAssets.delete(`${retired.handle}:${retired.revision}`);
    }
    if (packet.programs.length > 0) installPublicationPrograms(this.assets, packet.programs);
    const rows: {
      readonly handle: number;
      readonly value: Asset;
      readonly guid?: string | undefined;
    }[] = [];
    for (const row of packet.assets) {
      this.acceptMaterialProjection(row);
      rows.push(row);
    }
    for (const versionRow of packet.assetVersions ?? []) {
      const value =
        versionRow.value ??
        (versionRow.preparedRevision === undefined
          ? undefined
          : (this.resolvePreparedMesh?.(versionRow.handle, versionRow.preparedRevision) as
              | Asset
              | undefined));
      if (value === undefined) continue;
      this.versionedAssets.set(`${versionRow.handle}:${versionRow.revision}`, value);
      if (!this.sourceAssets.has(versionRow.handle)) {
        rows.push({ handle: versionRow.handle, value });
      }
    }
    for (const prepared of packet.preparedAssets ?? []) {
      const mesh = this.resolvePreparedMesh?.(prepared.handle, prepared.revision);
      if (mesh === undefined) continue;
      this.versionedAssets.set(`${prepared.handle}:${prepared.revision}`, mesh as unknown as Asset);
      rows.push({ handle: prepared.handle, value: mesh as unknown as Asset });
      this.onPreparedMeshAdopted?.(prepared.handle, prepared.revision);
    }
    // Dependencies first; rows of one rank keep their published order.
    rows.sort((a, b) => receivedAssetRank(a.value) - receivedAssetRank(b.value));
    for (const row of rows) this.upsertSourceRow(row.handle, row.value, row.guid);
    for (const patch of packet.assetPatches) {
      const patched = applyReceivedAssetPatch(
        this.assets,
        patch,
        this.sourceAssets,
        this.localTargetSource,
      );
      if (!patched.ok) return err(patched.error as unknown as RenderError);
    }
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
      out.set(source, this.sourceOfLocal.get(filter.value.assetHandle as number) ?? 0);
    });
    return out;
  }

  resolveCameraEntityKey = (entity: EntityHandle): number => {
    return this.replica.source(entity) ?? Number(entity);
  };

  getEditorAssistance(): unknown {
    return this.lastEditorAssistance;
  }

  resolvePublishedMesh = (handle: number, revision?: number): MeshAsset | undefined => {
    if (revision !== undefined) {
      const version = this.versionedAssets.get(`${handle}:${revision}`);
      if (version !== undefined && version.kind === 'mesh') return version;
      const prepared = this.resolvePreparedMesh?.(handle, revision);
      if (prepared !== undefined) return prepared;
    }
    const current = this.sourceValues.get(handle);
    return current !== undefined && current.kind === 'mesh' ? current : undefined;
  };

  accept(message: RenderPublicationMessage): Result<World, RenderError> {
    const decoded = decodeRenderPublication(message, this.acceptedMetadata);
    if (!decoded.ok) return err(decoded.error as unknown as RenderError);
    const packet = decoded.value;
    this.acceptedMetadata = packet.metadata;
    this.lastIdentity = { source: packet.source, epoch: packet.epoch };
    this.lastPacket = packet;
    const targetsSynced = this.syncTargets(packet);
    if (!targetsSynced.ok) return targetsSynced;
    const assetsSynced = this.syncAssets(packet);
    if (!assetsSynced.ok) return assetsSynced;
    if (packet.canvasFrames !== undefined && packet.canvasFrames.length > 0) {
      this.onCanvasFrames?.(packet.canvasFrames);
    }
    if (packet.replica === undefined) {
      return err(shapeError('publication carries no render World delta'));
    }
    const applied = this.replica.apply(packet.replica);
    if (!applied.ok) return err(shapeError(applied.error.message));
    if (this.assetMappingChanged) {
      this.assetMappingChanged = false;
      const resolved = this.replica.resolveReferences();
      if (!resolved.ok) return err(shapeError(resolved.error.message));
    }
    if (packet.metadata.lightFunctionAtlasSettings !== undefined) {
      setLightFunctionAtlasSettings(this.world, packet.metadata.lightFunctionAtlasSettings);
    }
    if (packet.transparentSort !== undefined) {
      TransparentSort.configure(this.world, packet.transparentSort);
    }
    applyReceivedActiveCamera(this.world, packet.metadata.activeCamera, (source) =>
      this.replica.entity(source),
    );
    this.waterWorld.reconcile();
    const editor = packet.features.find((row) => row.identity === 'forgeax.editor-assistance');
    this.lastEditorAssistance =
      editor !== undefined && editor.failure === undefined ? editor.data : undefined;
    return ok(this.world);
  }

  dispose(): void {
    void this.waterWorld.dispose();
    this.replica.clear();
    for (const sourceHandle of [...this.sourceAssets.keys()]) {
      this.forgetLocal(sourceHandle);
    }
    this.sourceAssets.clear();
    this.sourceOfLocal.clear();
    this.sourceValues.clear();
    this.sourceAssetGuids.clear();
    this.sourceMaterialProjections.clear();
    this.guidToLocal.clear();
    this.versionedAssets.clear();
    this.publishedTargetSources = new Map();
    this.cameraTargets.clear();
    this.planarReflectionTargets.clear();
    this.cubeCameraTargets.clear();
    this.targetMaterials.clear();
    this.lastEditorAssistance = undefined;
    this.acceptedMetadata = undefined;
    this.lastIdentity = undefined;
    this.lastPacket = undefined;
    this.assets.dispose();
  }
}
