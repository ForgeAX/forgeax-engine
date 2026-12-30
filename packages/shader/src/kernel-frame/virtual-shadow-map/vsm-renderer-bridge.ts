// Modular bridge between KernelStandardSceneRenderer / StandardRendererPasses and VirtualShadowMapController.
// Keeps `standard-renderer.ts` and `standard-renderer-passes.ts` well below the 4,096-line limit.

import type { ClusterLodController } from '../cluster-lod/cluster-lod-controller.js';
import {
  buildMaterialsByIdMap,
  resolveClusterLodConfig,
} from '../cluster-lod/cluster-lod-draw-encode.js';
import type {
  DirectRowIndirectMaterialMeta,
  DirectRowIndirectObjectInfo,
} from '../direct-row-indirect.js';
import type { KernelAssetApi, RenderKernelExecutionTarget } from '../kernel-interfaces.js';
import {
  type KernelError,
  kernelErr,
  type MaterialId,
  type MeshId,
  type Result,
  type SamplerId,
  type TextureId,
} from '../kernel-primitives.js';
import { resolveRenderScaledExtent } from '../math.js';
import type { KernelSceneObjects } from '../scene-objects.js';
import type { KernelSceneSource } from '../scene-source.js';
import type { ChangedShadowBoundsTracker } from '../shadow-cache.js';
import type { KernelStandardGraphTopology } from '../standard-graph-passes.js';
import type {
  CachedCustomShaderRecord,
  CachedMaterialRecord,
  CachedMeshRecord,
} from '../standard-renderer-resources.js';
import type {
  KernelResourceKey,
  KernelStandardFrameInput,
  KernelStandardMaterialInput,
} from '../types.js';
import type { VirtualShadowMapAttributionSnapshot } from './vsm-attribution.js';
import { type PreparedVirtualShadowMapPlan, VirtualShadowMapController } from './vsm-controller.js';
import {
  isVirtualShadowMapOptionEnabled,
  type VirtualShadowMapDirtyTarget,
  type VirtualShadowMapFrameDiagnostics,
  type VirtualShadowMapGpuTelemetry,
  type VirtualShadowMapOwnershipSnapshot,
} from './vsm-types.js';
import {
  invokeVsmPreparation,
  prepareVsmForHost,
  resumeVsmPreparation,
  suspendVsmPreparation,
} from './vsm-upload-status.js';

function tupleEquals(a: readonly number[] | undefined, b: readonly number[] | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return false;
  }
  return true;
}

function isMaskedLikeInput(input: KernelStandardMaterialInput): boolean {
  return (
    input.alphaMode === 'mask' ||
    input.alphaHash === true ||
    input.alphaToCoverage === true ||
    (input.alphaCutoff ?? 0) > 0
  );
}

/**
 * Checks whether updating a material from `prevInput` to `nextInput` changes any shadow-caster
 * state (alpha mode/cutoff/mask texture/UV, cull mode, custom shadow/surface deformation, or clip shadows).
 * Pure PBR surface edits (albedo RGB, roughness, metallic, emissive, normal map) return `false`.
 */
function isTransparentLikeInput(input: KernelStandardMaterialInput): boolean {
  return input.transparent === true || input.alphaMode === 'blend' || input.additive === true;
}

function didMaterialShadowTopologyChange(
  prevInput: KernelStandardMaterialInput,
  nextInput: KernelStandardMaterialInput,
): boolean {
  if (
    isMaskedLikeInput(prevInput) !== isMaskedLikeInput(nextInput) ||
    isTransparentLikeInput(prevInput) !== isTransparentLikeInput(nextInput) ||
    (prevInput.cullMode ?? 'back') !== (nextInput.cullMode ?? 'back') ||
    Boolean(prevInput.doubleSided) !== Boolean(nextInput.doubleSided)
  ) {
    return true;
  }
  if (
    prevInput.customShadowShaderKey !== nextInput.customShadowShaderKey ||
    prevInput.surfaceModuleWgsl !== nextInput.surfaceModuleWgsl ||
    Boolean(prevInput.clipShadows) !== Boolean(nextInput.clipShadows)
  ) {
    return true;
  }
  return (
    Boolean(nextInput.clipShadows) &&
    (prevInput.clippingPlanes?.length ?? 0) !== (nextInput.clippingPlanes?.length ?? 0)
  );
}

function didMaskedMaterialShadowInputsChange(
  prevInput: KernelStandardMaterialInput,
  nextInput: KernelStandardMaterialInput,
): boolean {
  return (
    (prevInput.alphaCutoff ?? 0.5) !== (nextInput.alphaCutoff ?? 0.5) ||
    prevInput.baseColor[3] !== nextInput.baseColor[3] ||
    prevInput.baseColorTextureKey !== nextInput.baseColorTextureKey ||
    prevInput.samplerKey !== nextInput.samplerKey ||
    Boolean(prevInput.flipYBaseColor) !== Boolean(nextInput.flipYBaseColor) ||
    !tupleEquals(prevInput.uvTransform, nextInput.uvTransform)
  );
}

export function didMaterialShadowStateChange(
  prevInput: KernelStandardMaterialInput,
  nextInput: KernelStandardMaterialInput,
): boolean {
  if (didMaterialShadowTopologyChange(prevInput, nextInput)) return true;
  if (!isMaskedLikeInput(nextInput)) return false;
  return didMaskedMaterialShadowInputsChange(prevInput, nextInput);
}

export interface RendererVirtualShadowMapHost {
  readonly objects: KernelSceneObjects;
  readonly sceneSources: ReadonlyMap<KernelResourceKey, KernelSceneSource>;
  readonly meshesById: ReadonlyMap<MeshId, CachedMeshRecord>;
  readonly materials: ReadonlyMap<KernelResourceKey, CachedMaterialRecord>;
  readonly materialMetaById: ReadonlyMap<MaterialId, DirectRowIndirectMaterialMeta>;
  readonly customShaders?: ReadonlyMap<KernelResourceKey, CachedCustomShaderRecord> | undefined;
  readonly clusterController?: ClusterLodController | undefined;
  readonly defaultWhiteTexture: TextureId;
  readonly defaultMaterialSampler: SamplerId;
  readonly getRowToObjectId: () => ArrayLike<number> | undefined;
  readonly resolveObject: (objectId: number) => DirectRowIndirectObjectInfo | undefined;
  readonly supportsGpu: () => boolean;
}

export class RendererVirtualShadowMapState {
  readonly controller: VirtualShadowMapController;
  private readonly materialsById = new Map<MaterialId, CachedMaterialRecord>();
  private readonly casterCounts = { staticCasterCount: 0, dynamicCasterCount: 0 };
  private readonly trackerScratch: ChangedShadowBoundsTracker[] = [];
  private host: RendererVirtualShadowMapHost | undefined;

  private readonly emitWorldBounds = (
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
  ): void => {
    this.controller.recordInvalidatedWorldBounds(minX, minY, minZ, maxX, maxY, maxZ);
  };

  readonly onSceneObjectsCleared = (objects: KernelSceneObjects): void => {
    if (!this.controller.hasRetainedState()) return;
    this.controller.notifyCameraCut();
    objects.collectAllShadowCasterWorldBounds(this.emitWorldBounds);
  };

  private readonly handleSceneObjectsCleared = (objects: KernelSceneObjects): void => {
    const root = this.host?.objects;
    if (root !== undefined && root !== objects) root.consumeShadowChanges(objects, true);
    this.onSceneObjectsCleared(objects);
  };

  constructor(
    kernel: RenderKernelExecutionTarget,
    assets: KernelAssetApi,
    host?: RendererVirtualShadowMapHost,
  ) {
    this.controller = new VirtualShadowMapController(kernel, assets);
    if (host !== undefined) this.bindHost(host);
  }

  bindHost(host: RendererVirtualShadowMapHost, attachClearHooks = true): void {
    this.host = host;
    if (!attachClearHooks) return;
    host.objects.setBeforeClearShadowCastersHook(this.handleSceneObjectsCleared);
    for (const src of host.sceneSources.values()) {
      this.attachSceneSource(src);
    }
  }

  attachSceneSource(source: KernelSceneSource): void {
    source.internalObjects.setBeforeClearShadowCastersHook(this.handleSceneObjectsCleared);
  }

  readonly capturePendingBounds = (opt: KernelStandardFrameInput['virtualShadowMap']) => {
    const h = this.host;
    if (h !== undefined) {
      return this.captureAndResetSceneShadowBounds(opt, h.objects, h.sceneSources.values());
    }
    return undefined;
  };

  readonly prepareFromPassHost = (
    input: Omit<KernelStandardFrameInput, 'objects'>,
    topology: KernelStandardGraphTopology,
    width: number,
    height: number,
    shadowLightIdx: number,
    hasContactShadow: boolean,
  ): Result<PreparedVirtualShadowMapPlan, KernelError> | undefined => {
    const parent = suspendVsmPreparation();
    try {
      const h = this.host;
      const result =
        h &&
        prepareVsmForHost(this, this.controller, this.prepareForTopology, {
          input,
          topology,
          width,
          height,
          shadowLightIdx,
          hasContactShadow,
          supportsCompute: h.supportsGpu(),
          defaultWhiteTexture: h.defaultWhiteTexture,
          defaultMaterialSampler: h.defaultMaterialSampler,
          rowToObjectId: h.getRowToObjectId(),
          resolveObject: h.resolveObject,
          meshesById: h.meshesById,
          materials: h.materials,
          materialMetaById: h.materialMetaById,
          customShaders: h.customShaders,
          clusterController: h.clusterController,
        });
      if (result) return result;
      if (
        !isVirtualShadowMapOptionEnabled(input.virtualShadowMap) ||
        topology.compositeOnly ||
        shadowLightIdx < 0
      )
        return undefined;
      return kernelErr(
        'kernel-capability-unsupported',
        'VirtualShadowMap',
        'a supported directional VSM configuration',
        this.diagnostics?.fallbackReason ?? 'VSM could not be prepared',
      );
    } finally {
      resumeVsmPreparation(parent);
    }
  };

  onMaterialUpdated(
    prevInput: KernelStandardMaterialInput,
    nextInput: KernelStandardMaterialInput,
    materialIds: readonly (MaterialId | undefined)[],
  ): void {
    if (!this.controller.hasRetainedState()) return;
    if (!didMaterialShadowStateChange(prevInput, nextInput)) return;
    this.invalidateMaterialIds(materialIds);
  }

  onMaterialRecordUpdated(prevInput: KernelStandardMaterialInput, mat: CachedMaterialRecord): void {
    this.onMaterialUpdated(prevInput, mat.input, [
      mat.materialId,
      mat.skinnedMaterialId,
      mat.clipCapMaterialId,
      mat.clipCapSkinnedMaterialId,
    ]);
  }

  onMaterialExtraParamsUpdated(mat: CachedMaterialRecord): void {
    if (!this.controller.hasRetainedState()) return;
    const mayAffectShadow =
      mat.masked ||
      mat.canDiscard ||
      mat.input.customShadowShaderKey !== undefined ||
      mat.input.surfaceModuleWgsl !== undefined;
    if (!mayAffectShadow) return;
    this.invalidateMaterial(mat);
  }

  invalidateMaterialIds(materialIds: readonly (MaterialId | undefined)[]): void {
    const h = this.host;
    if (h === undefined || !this.controller.hasRetainedState()) return;
    h.objects.collectShadowBoundsForMaterialIds(materialIds, this.emitWorldBounds);
    for (const src of h.sceneSources.values()) {
      src.internalObjects.collectShadowBoundsForMaterialIds(materialIds, this.emitWorldBounds);
    }
  }

  invalidateMaterial(mat: CachedMaterialRecord): void {
    this.invalidateMaterialIds([
      mat.materialId,
      mat.skinnedMaterialId,
      mat.clipCapMaterialId,
      mat.clipCapSkinnedMaterialId,
    ]);
  }

  invalidateTexture(textureKey: KernelResourceKey): void {
    const h = this.host;
    if (h === undefined || !this.controller.hasRetainedState()) return;
    for (const mat of h.materials.values()) {
      if (
        (mat.masked || isMaskedLikeInput(mat.input)) &&
        mat.input.baseColorTextureKey === textureKey
      ) {
        this.invalidateMaterial(mat);
      }
    }
  }

  invalidateMesh(meshId: MeshId): void {
    const h = this.host;
    if (h === undefined) return;
    const nextBounds = h.meshesById.get(meshId);
    const emit = this.controller.hasRetainedState() ? this.emitWorldBounds : undefined;
    h.objects.updateMeshBoundsAndCollectShadowWorldBounds(meshId, nextBounds, emit);
    for (const src of h.sceneSources.values()) {
      src.internalObjects.updateMeshBoundsAndCollectShadowWorldBounds(meshId, nextBounds, emit);
    }
  }

  beginFrameBatch(): void {
    this.controller.beginFrameBatch();
  }

  endFrameBatch(): void {
    this.controller.endFrameBatch();
  }

  abortFrameBatch(): void {
    this.controller.abortFrameBatch();
  }

  commitPreparedFrame(): void {
    this.controller.commitPreparedFrame();
  }

  discardPreparedFrame(): void {
    this.controller.discardPreparedFrame();
  }

  get diagnostics(): VirtualShadowMapFrameDiagnostics | undefined {
    return this.controller.diagnostics;
  }

  hasRetainedState(): boolean {
    return this.controller.hasRetainedState();
  }

  invalidate(target: VirtualShadowMapDirtyTarget = 'all'): void {
    this.controller.invalidate(target);
  }

  notifyCameraCut(): void {
    this.controller.notifyCameraCut();
  }

  readGpuTelemetry(): Promise<VirtualShadowMapGpuTelemetry | undefined> {
    return this.controller.readGpuTelemetry();
  }

  readGpuOwnership(): Promise<VirtualShadowMapOwnershipSnapshot | undefined> {
    return this.controller.readGpuOwnership();
  }

  readGpuAttribution(): Promise<VirtualShadowMapAttributionSnapshot | undefined> {
    return this.controller.readGpuAttribution();
  }

  recover(): void {
    this.controller.recover();
  }

  dispose(): void {
    this.controller.dispose();
    this.materialsById.clear();
    this.trackerScratch.length = 0;
  }

  /** Feeds folded root shadow trackers into the VSM controller without resetting root trackers. */
  captureRootShadowBounds(
    opt: KernelStandardFrameInput['virtualShadowMap'],
    rootObjects: KernelSceneObjects,
  ): void {
    const enabled = isVirtualShadowMapOptionEnabled(opt);
    if (!enabled && !this.controller.hasRetainedState()) return;
    const list = this.trackerScratch;
    list.length = 0;
    list.push(rootObjects.staticShadowChanges, rootObjects.dynamicShadowChanges);
    this.controller.capturePendingShadowBounds(enabled, list);
    list.length = 0;
  }

  /**
   * Captures Old + New world AABBs from `rootObjects` and all `sceneSources` BEFORE CSM clears
   * `rootObjects.*ShadowChanges`, and resets `sceneSources` shadow trackers so boxes are consumed
   * exactly once per frame. Captured boxes stay in `controller.pendingWorldBoxes` until
   * `commitPreparedFrame()` runs after GPU submission succeeds.
   */
  captureAndResetSceneShadowBounds(
    opt: KernelStandardFrameInput['virtualShadowMap'],
    rootObjects: KernelSceneObjects,
    sceneSources: Iterable<KernelSceneSource>,
  ) {
    const counts = this.casterCounts;
    counts.staticCasterCount = rootObjects.staticShadowCasters;
    counts.dynamicCasterCount = rootObjects.dynamicShadowCasters;
    for (const src of sceneSources) {
      const objects = src.internalObjects;
      counts.staticCasterCount += objects.staticShadowCasters;
      counts.dynamicCasterCount += objects.dynamicShadowCasters;
      rootObjects.consumeShadowChanges(objects);
    }
    this.captureRootShadowBounds(opt, rootObjects);
    return counts;
  }

  prepareForTopology(args: {
    readonly input: Omit<KernelStandardFrameInput, 'objects'>;
    readonly topology: KernelStandardGraphTopology;
    readonly width: number;
    readonly height: number;
    readonly shadowLightIdx: number;
    readonly hasContactShadow: boolean;
    readonly supportsCompute: boolean;
    readonly defaultWhiteTexture: TextureId;
    readonly defaultMaterialSampler: SamplerId;
    readonly rowToObjectId: ArrayLike<number> | undefined;
    readonly resolveObject: (objectId: number) => DirectRowIndirectObjectInfo | undefined;
    readonly meshesById: ReadonlyMap<MeshId, CachedMeshRecord>;
    readonly materials: ReadonlyMap<KernelResourceKey, CachedMaterialRecord>;
    readonly materialMetaById: ReadonlyMap<MaterialId, DirectRowIndirectMaterialMeta>;
    readonly customShaders?: ReadonlyMap<KernelResourceKey, CachedCustomShaderRecord> | undefined;
    readonly clusterController?: ClusterLodController | undefined;
  }): PreparedVirtualShadowMapPlan | undefined {
    const parent = suspendVsmPreparation(this);
    try {
      const opt = args.input.virtualShadowMap;
      if (!isVirtualShadowMapOptionEnabled(opt) && !this.controller.hasRetainedState()) {
        return undefined;
      }
      if (args.topology.compositeOnly === true) return undefined;
      const { width: viewW, height: viewH } = resolveRenderScaledExtent(
        args.width,
        args.height,
        args.topology.renderScale,
        args.topology.fixedSceneScale,
      );
      buildMaterialsByIdMap(args.materials, this.materialsById);
      const controller = this.controller;
      return invokeVsmPreparation(parent === this, controller, controller.prepareFrame, {
        options: opt,
        externalShadowCastersRevision: args.input.shadowCastersRevision,
        supportsCompute: args.supportsCompute,
        deferredPath: args.topology.deferredPath === true,
        forwardDepthReceiver:
          args.topology.supportsScene4Bgl &&
          args.topology.prepassMode === 'single-sample' &&
          !args.topology.directTargetOutput &&
          !args.topology.hasExternalDepthTarget &&
          !args.topology.forwardScreenShadow &&
          !args.hasContactShadow,
        isMsaa: (args.topology.sampleCount ?? 1) > 1,
        hdrFormat: args.topology.hdrFormat,
        viewWidth: viewW,
        viewHeight: viewH,
        camera: args.input.camera,
        lights: args.input.lights,
        shadowLightIdx: args.shadowLightIdx,
        hasContactShadow: args.hasContactShadow,
        defaultWhiteTexture: args.defaultWhiteTexture,
        defaultMaterialSampler: args.defaultMaterialSampler,
        rowToObjectId: args.rowToObjectId,
        resolveObject: args.resolveObject,
        meshesById: args.meshesById,
        materialsByKey: args.materials,
        materialsById: this.materialsById,
        materialMetaById: args.materialMetaById,
        customShaders: args.customShaders,
        clusterController: args.clusterController,
        clusterConfig: resolveClusterLodConfig(args.input.clusterLod),
      });
    } finally {
      resumeVsmPreparation(parent);
    }
  }
}

export function resolveVirtualShadowMapTopologyOverlay(
  baseBuilt: { readonly topology: KernelStandardGraphTopology; readonly topoKey: string },
  vsmPlan: PreparedVirtualShadowMapPlan | undefined,
): { readonly topology: KernelStandardGraphTopology; readonly topoKey: string } {
  if (vsmPlan?.active !== true || baseBuilt.topology.compositeOnly === true) {
    return baseBuilt;
  }
  const wantDbg = vsmPlan.debugMode !== undefined;
  return {
    topology: {
      ...baseBuilt.topology,
      virtualShadowMap: true,
      ...(wantDbg ? { virtualShadowMapDebug: true } : {}),
    },
    topoKey: `${baseBuilt.topoKey}:vsm1${wantDbg ? ':vsmdbg' : ''}`,
  };
}
