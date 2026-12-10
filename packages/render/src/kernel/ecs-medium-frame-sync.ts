// Per-frame GPU resource synchronization for `single-layer-medium` custom surfaces:
//   - Uploads dirty ranges of `SurfaceDynamicInputFrame.page` (`ReadonlyDynamicInputPage`) to a
//     read-only GPU storage buffer (`@group(1) @binding(11)`) and commits upload receipts.
//   - Maps `DynamicInputRange.member` identities (`worldIdentity`, `entityKey`, `drawItemIndex`,
//     `instanceOrdinal`) to GPU scene object slots in `s_dyn_ranges` (`@group(1) @binding(13)`).
//   - Updates `MediumFrameUniform` (`@group(1) @binding(12)`), `PlanarReflectionUniform`
//     (`@group(1) @binding(16)`), `planarReflectionTexture` (`@group(1) @binding(15)`), and
//     `t_opaque_depth` (`@group(1) @binding(10)`).

import type { EntityHandle, World } from '@forgeax/engine-ecs';
import {
  type BufferId,
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  type KernelStandardCameraInput,
  type KernelStandardMaterialCustomBinding,
  type KernelStandardSceneRenderer,
  kernelMat4Invert,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureId,
} from '@forgeax/engine-render-kernel';
import type { SurfaceDynamicInputFrame } from '../surface/dynamic-input';
import {
  MEDIUM_DYN_RANGES_BINDING,
  MEDIUM_DYN_RECORDS_BINDING,
  MEDIUM_FRAME_UNIFORM_BINDING,
  MEDIUM_OPAQUE_DEPTH_BINDING,
  MEDIUM_PLANAR_TEXTURE_BINDING,
  MEDIUM_PLANAR_UNIFORM_BINDING,
} from './ecs-medium-surface-wgsl';
import type { ActivePlanarReflectionBinding } from './ecs-reflection-sync';
import type { EcsSceneSource } from './ecs-scene-source';

const BUF_USAGE_STORAGE_COPY_DST = 0x0080 | 0x0008;
const BUF_USAGE_UNIFORM_COPY_DST = 0x0040 | 0x0008;
const TEX_USAGE_SAMPLE_COPY_DST = 0x04 | 0x02;
const MEDIUM_FRAME_UBO_BYTES = 96; // mat4x4 (64) + frame_meta (16) + range_meta (16)
const PLANAR_UNIFORM_BYTES = 112; // mat4x4 (64) + plane (16) + capture (16) + receiverFade (16)

export interface SurfaceDynamicInputStats {
  readonly active: boolean;
  readonly hasSingleLayerMedium: boolean;
  readonly mediumMaterialCount: number;
  readonly surfaceFrameRangeBuilds: number;
  readonly surfaceFrameMemberScans: number;
  readonly surfaceFrameRowAllocations: number;
  readonly lastUploadedBytes: number;
  readonly lastRangeCount: number;
  readonly lastProjectionRevision: number;
  readonly liveBufferBytes: number;
  readonly peakBufferBytes: number;
  readonly memberIds: readonly string[];
}

export class EcsMediumFrameSync {
  private currentFrame: SurfaceDynamicInputFrame | undefined;
  private dynRecordsBuf: BufferId | undefined;
  private dynRecordsCapBytes = 0;
  private dynRangesBuf: BufferId | undefined;
  private dynRangesCapSlots = 0;
  private lastWrittenRangeSlots = 0;
  private lastResolvedRangeCount = 0;
  private mediumFrameUbo: BufferId | undefined;
  private planarUbo: BufferId | undefined;
  private planarFallbackTex: TextureId | undefined;

  private readonly invVpScratch = new Float32Array(16);
  private readonly mediumFrameF32 = new Float32Array(MEDIUM_FRAME_UBO_BYTES / 4);
  private readonly mediumFrameU32 = new Uint32Array(this.mediumFrameF32.buffer);
  private readonly mediumFrameBytes = new Uint8Array(this.mediumFrameF32.buffer);
  private readonly planarUboF32 = new Float32Array(PLANAR_UNIFORM_BYTES / 4);
  private readonly planarUboBytes = new Uint8Array(this.planarUboF32.buffer);
  private dynRangesScratch = new Uint32Array(64 * 4);

  // Retained statistics for cost-budget and stability diagnostics.
  private lastPageIdentity = '';
  private lastPageRef: unknown;
  private lastProjectionRevision = -1;
  private lastRangeSignature = '';
  private surfaceFrameRangeBuilds = 0;
  private surfaceFrameMemberScans = 0;
  private surfaceFrameRowAllocations = 0;
  private lastUploadedBytes = 0;
  private lastRangeCount = 0;
  private lastHasMedium = false;
  private lastMediumMaterialCount = 0;
  private peakBufferBytes = 0;
  private lastMemberIds: readonly string[] = Object.freeze([]);

  setSurfaceDynamicInput(frame: SurfaceDynamicInputFrame | undefined): void {
    this.currentFrame = frame;
  }

  getSurfaceDynamicInput(): SurfaceDynamicInputFrame | undefined {
    return this.currentFrame;
  }

  private trackBufferPeak(): void {
    const live =
      this.dynRecordsCapBytes +
      this.dynRangesCapSlots * 16 +
      (this.mediumFrameUbo !== undefined ? MEDIUM_FRAME_UBO_BYTES : 0) +
      (this.planarUbo !== undefined ? PLANAR_UNIFORM_BYTES : 0);
    if (live > this.peakBufferBytes) this.peakBufferBytes = live;
  }

  private ensureBaseResources(assets: KernelAssetApi & KernelOwnedAssetApi): boolean {
    if (this.dynRecordsBuf === undefined) {
      const cap = 256;
      const res = assets.createBuffer({
        size: cap,
        usage: BUF_USAGE_STORAGE_COPY_DST,
        label: 'ecs.medium.dyn-records',
      });
      if (!res.ok) return false;
      this.dynRecordsBuf = res.value;
      this.dynRecordsCapBytes = cap;
    }
    if (this.dynRangesBuf === undefined) {
      const capSlots = 64;
      const res = assets.createBuffer({
        size: capSlots * 16,
        usage: BUF_USAGE_STORAGE_COPY_DST,
        label: 'ecs.medium.dyn-ranges',
      });
      if (!res.ok) return false;
      this.dynRangesBuf = res.value;
      this.dynRangesCapSlots = capSlots;
    }
    if (this.mediumFrameUbo === undefined) {
      const res = assets.createBuffer({
        size: MEDIUM_FRAME_UBO_BYTES,
        usage: BUF_USAGE_UNIFORM_COPY_DST,
        label: 'ecs.medium.frame-ubo',
      });
      if (!res.ok) return false;
      this.mediumFrameUbo = res.value;
    }
    if (this.planarUbo === undefined) {
      const res = assets.createBuffer({
        size: PLANAR_UNIFORM_BYTES,
        usage: BUF_USAGE_UNIFORM_COPY_DST,
        label: 'ecs.medium.planar-ubo',
      });
      if (!res.ok) return false;
      this.planarUbo = res.value;
    }
    if (this.planarFallbackTex === undefined) {
      const res = assets.createTexture(
        {
          width: 1,
          height: 1,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          usage: TEX_USAGE_SAMPLE_COPY_DST,
          label: 'ecs.medium.planar-fallback',
        },
        new Uint8Array([0, 0, 0, 0]),
      );
      if (!res.ok) return false;
      this.planarFallbackTex = res.value;
    }
    this.trackBufferPeak();
    return true;
  }

  /**
   * Prepares fallback bindings before offscreen reflection captures so `single-layer-medium`
   * materials never alias an offscreen target being written in the capture pass.
   */
  bindFallbackBeforeCapture(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    renderer: KernelStandardSceneRenderer,
    ecsSource: EcsSceneSource,
    width: number,
    height: number,
  ): void {
    if (!ecsSource.hasSingleLayerMediumMaterials) return;
    if (!this.ensureBaseResources(assets)) return;
    const depthRes = renderer.ensureOpaqueDepthSnapshotTexture(
      Math.max(1, width),
      Math.max(1, height),
    );
    if (!depthRes.ok) return;
    this.planarUboF32.fill(0);
    if (this.planarUbo !== undefined) {
      assets.writeBuffer(this.planarUbo, 0, this.planarUboBytes);
    }
    if (this.planarFallbackTex === undefined) return;
    const bindings = this.buildCustomBindings(depthRes.value, this.planarFallbackTex);
    if (bindings !== undefined) ecsSource.setMediumCustomBindings(bindings);
  }

  syncForFrame(input: {
    readonly world: World;
    readonly assets: KernelAssetApi & KernelOwnedAssetApi;
    readonly renderer: KernelStandardSceneRenderer;
    readonly ecsSource: EcsSceneSource;
    readonly camera: KernelStandardCameraInput;
    readonly width: number;
    readonly height: number;
    readonly frameId: number;
    readonly activePlanar: ActivePlanarReflectionBinding | undefined;
  }): void {
    const { world, assets, renderer, ecsSource, camera, width, height, frameId, activePlanar } =
      input;
    const hasMedium = ecsSource.hasSingleLayerMediumMaterials;
    this.lastHasMedium = hasMedium;
    this.lastMediumMaterialCount = ecsSource.singleLayerMediumMaterialCount;
    const frame = this.currentFrame;
    if (!hasMedium && frame === undefined) {
      this.lastUploadedBytes = 0;
      return;
    }
    if (!this.ensureBaseResources(assets)) return;

    // 1. Upload dirty dynamic-input page bytes and project per-member ranges onto GPU slots.
    this.lastUploadedBytes = 0;
    let defaultStart = 0;
    let defaultCount = 0;
    let defaultInst = 0;
    let hasDynInput = 0;
    if (frame !== undefined) {
      hasDynInput = 1;
      const pageIdentity = this.uploadDynamicPage(assets, frame);
      const defaults = this.syncDynamicRanges(
        assets,
        world,
        ecsSource,
        renderer,
        frame,
        pageIdentity,
        frameId,
      );
      defaultStart = defaults.defaultStart;
      defaultCount = defaults.defaultCount;
      defaultInst = defaults.defaultInst;
    }

    if (!hasMedium) return;

    // 3. Ensure opaque depth snapshot texture.
    const depthRes = renderer.ensureOpaqueDepthSnapshotTexture(
      Math.max(1, width),
      Math.max(1, height),
    );
    if (!depthRes.ok) return;

    // 4. Write MediumFrameUniform (inv_view_proj, frame_meta, range_meta).
    this.writeMediumFrameUniform(
      assets,
      camera,
      frame,
      width,
      height,
      hasDynInput,
      defaultStart,
      defaultCount,
      defaultInst,
    );

    // 5. Write PlanarReflectionUniform and bind the 6 medium resources.
    if (this.planarFallbackTex === undefined) return;
    const planarTexId = this.writePlanarUniform(assets, activePlanar, this.planarFallbackTex);
    const bindings = this.buildCustomBindings(depthRes.value, planarTexId);
    if (bindings !== undefined) ecsSource.setMediumCustomBindings(bindings);
  }

  private uploadDynamicPage(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    frame: SurfaceDynamicInputFrame,
  ): string {
    const page = frame.page;
    const neededBytes = Math.max(256, (page.bytes.byteLength + 15) & ~15);
    let fullUploadRequired = false;
    const pageIdentity = `${page.sourceId}:${page.pageId}:${page.layout.identity}`;
    if (pageIdentity !== this.lastPageIdentity || page !== this.lastPageRef) {
      this.lastPageIdentity = pageIdentity;
      this.lastPageRef = page;
      fullUploadRequired = true;
    }
    if (this.dynRecordsBuf === undefined || this.dynRecordsCapBytes < neededBytes) {
      if (this.dynRecordsBuf !== undefined) assets.destroyBuffer(this.dynRecordsBuf);
      const created = assets.createBuffer({
        size: neededBytes,
        usage: BUF_USAGE_STORAGE_COPY_DST,
        label: 'ecs.medium.dyn-records',
      });
      if (created.ok) {
        this.dynRecordsBuf = created.value;
        this.dynRecordsCapBytes = neededBytes;
        fullUploadRequired = true;
        this.trackBufferPeak();
      }
    }
    const uploadRes = page.beginUpload();
    if (!uploadRes.ok || this.dynRecordsBuf === undefined) return pageIdentity;
    const receipt = uploadRes.value;
    if (fullUploadRequired) {
      const aligned = new Uint8Array(neededBytes);
      aligned.set(page.bytes);
      assets.writeBuffer(this.dynRecordsBuf, 0, aligned);
    } else {
      for (const dirty of receipt.ranges) {
        const start = dirty.byteStart & ~3;
        const end = Math.min(page.bytes.byteLength, (dirty.byteEnd + 3) & ~3);
        if (end > start) {
          assets.writeBuffer(this.dynRecordsBuf, start, page.bytes.subarray(start, end));
        }
      }
    }
    if (receipt.bytes > 0 || fullUploadRequired) {
      page.commitUpload(receipt);
    }
    this.lastUploadedBytes = receipt.bytes;
    return pageIdentity;
  }

  private resolveMemberObjectSlotForRange(
    ecsSource: EcsSceneSource,
    renderer: KernelStandardSceneRenderer,
    range: NonNullable<SurfaceDynamicInputFrame['ranges']>[number],
  ): number | undefined {
    const directSlot = ecsSource.resolveMemberObjectSlot(
      range.member.entityKey as EntityHandle,
      range.member.drawItemIndex,
      range.member.instanceOrdinal,
    );
    if (directSlot !== undefined) return directSlot;
    const sceneEntityId = ecsSource.resolveMemberEntityId(
      range.member.entityKey as EntityHandle,
      range.member.drawItemIndex,
      range.member.instanceOrdinal,
    );
    return sceneEntityId === undefined ? undefined : renderer.getSceneObjectId(sceneEntityId);
  }

  private rebuildDynamicRangeTable(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    world: World,
    ecsSource: EcsSceneSource,
    renderer: KernelStandardSceneRenderer,
    ranges: NonNullable<SurfaceDynamicInputFrame['ranges']>,
  ): boolean {
    let maxObjSlot = 0;
    let worldRangeCount = 0;
    const resolved: {
      readonly slot: number;
      readonly start: number;
      readonly count: number;
      readonly inst: number;
    }[] = [];
    for (const range of ranges) {
      if (range.member.worldIdentity !== world.identity) continue;
      worldRangeCount += 1;
      const objSlot = this.resolveMemberObjectSlotForRange(ecsSource, renderer, range);
      if (objSlot === undefined) continue;
      if (objSlot > maxObjSlot) maxObjSlot = objSlot;
      resolved.push({
        slot: objSlot,
        start: range.recordStart,
        count: range.recordCount,
        inst: range.instanceIndex,
      });
    }
    this.surfaceFrameRowAllocations += resolved.length;
    this.lastResolvedRangeCount = resolved.length;
    const requiredSlots = Math.max(64, maxObjSlot + 1);
    this.ensureDynamicRangesBuffer(assets, requiredSlots);
    const writeSlots = Math.min(
      this.dynRangesCapSlots,
      Math.max(requiredSlots, this.lastWrittenRangeSlots),
    );
    this.lastWrittenRangeSlots = requiredSlots;
    this.dynRangesScratch.fill(0, 0, writeSlots * 4);
    for (const r of resolved) {
      const o = r.slot * 4;
      this.dynRangesScratch[o] = r.start >>> 0;
      this.dynRangesScratch[o + 1] = r.count >>> 0;
      this.dynRangesScratch[o + 2] = r.inst >>> 0;
      this.dynRangesScratch[o + 3] = 1;
    }
    if (this.dynRangesBuf !== undefined) {
      assets.writeBuffer(
        this.dynRangesBuf,
        0,
        new Uint8Array(
          this.dynRangesScratch.buffer,
          this.dynRangesScratch.byteOffset,
          writeSlots * 16,
        ),
      );
    }
    return resolved.length >= worldRangeCount;
  }

  private ensureDynamicRangesBuffer(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    requiredSlots: number,
  ): void {
    if (this.dynRangesBuf === undefined || this.dynRangesCapSlots < requiredSlots) {
      if (this.dynRangesBuf !== undefined) assets.destroyBuffer(this.dynRangesBuf);
      let nextCap = Math.max(64, this.dynRangesCapSlots);
      while (nextCap < requiredSlots) nextCap *= 2;
      const created = assets.createBuffer({
        size: nextCap * 16,
        usage: BUF_USAGE_STORAGE_COPY_DST,
        label: 'ecs.medium.dyn-ranges',
      });
      if (created.ok) {
        this.dynRangesBuf = created.value;
        this.dynRangesCapSlots = nextCap;
        this.lastWrittenRangeSlots = 0;
        this.trackBufferPeak();
      }
    }
    if (this.dynRangesScratch.length < this.dynRangesCapSlots * 4) {
      this.dynRangesScratch = new Uint32Array(this.dynRangesCapSlots * 4);
    }
  }

  private syncDynamicRanges(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    world: World,
    ecsSource: EcsSceneSource,
    renderer: KernelStandardSceneRenderer,
    frame: SurfaceDynamicInputFrame,
    pageIdentity: string,
    frameId: number,
  ): {
    readonly defaultStart: number;
    readonly defaultCount: number;
    readonly defaultInst: number;
  } {
    const ranges = frame.ranges ?? [];
    this.lastRangeCount = ranges.length;
    const firstRange = ranges[0];
    let defaultStart = 0;
    let defaultCount = 0;
    let defaultInst = 0;
    if (firstRange !== undefined) {
      defaultStart = firstRange.recordStart;
      defaultCount = firstRange.recordCount;
      defaultInst = firstRange.instanceIndex;
      const ids: string[] = [];
      for (const range of ranges) {
        const m = range.member;
        ids.push(
          JSON.stringify([m.worldIdentity, m.entityKey, m.drawItemIndex, m.instanceOrdinal]),
        );
      }
      this.lastMemberIds = Object.freeze(ids);
    } else {
      this.lastMemberIds = Object.freeze([]);
    }
    const rangeSig = `${world.identity}|${pageIdentity}|rev:${frame.projectionRevision}|n:${ranges.length}`;
    if (
      frame.projectionRevision !== this.lastProjectionRevision ||
      rangeSig !== this.lastRangeSignature
    ) {
      this.surfaceFrameRangeBuilds += 1;
      this.surfaceFrameMemberScans += ranges.length;
      if (this.rebuildDynamicRangeTable(assets, world, ecsSource, renderer, ranges)) {
        this.lastProjectionRevision = frame.projectionRevision;
        this.lastRangeSignature = rangeSig;
      }
    }
    for (const range of ranges) {
      frame.page.consume(range, frameId);
    }
    return { defaultStart, defaultCount, defaultInst };
  }

  private writeMediumFrameUniform(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    camera: KernelStandardCameraInput,
    frame: SurfaceDynamicInputFrame | undefined,
    width: number,
    height: number,
    hasDynInput: number,
    defaultStart: number,
    defaultCount: number,
    defaultInst: number,
  ): void {
    kernelMat4Invert(camera.viewProj, this.invVpScratch);
    const isOrtho =
      camera.projection === 'orthographic' ||
      (camera.proj !== undefined && (camera.proj[15] ?? 0) > 0.5);
    this.mediumFrameF32.set(this.invVpScratch, 0);
    this.mediumFrameF32[16] = frame?.frameTime ?? 0;
    this.mediumFrameF32[17] = isOrtho ? 1 : 0;
    this.mediumFrameF32[18] = Math.max(1, width);
    this.mediumFrameF32[19] = Math.max(1, height);
    this.mediumFrameU32[20] = defaultStart >>> 0;
    this.mediumFrameU32[21] = defaultCount >>> 0;
    this.mediumFrameU32[22] = defaultInst >>> 0;
    const hasUnresolvedRanges =
      (frame?.ranges?.length ?? 0) > 0 && this.lastResolvedRangeCount === 0;
    const rangeMode = hasDynInput === 0 ? 0 : hasUnresolvedRanges ? 2 : 1;
    this.mediumFrameU32[23] = rangeMode >>> 0;
    if (this.mediumFrameUbo !== undefined) {
      assets.writeBuffer(this.mediumFrameUbo, 0, this.mediumFrameBytes);
    }
  }

  private writePlanarUniform(
    assets: KernelAssetApi & KernelOwnedAssetApi,
    activePlanar: ActivePlanarReflectionBinding | undefined,
    fallbackTex: TextureId,
  ): TextureId {
    let planarTexId = fallbackTex;
    this.planarUboF32.fill(0);
    if (activePlanar !== undefined) {
      planarTexId = activePlanar.textureId;
      this.planarUboF32.set(activePlanar.viewProjection, 0);
      this.planarUboF32[16] = activePlanar.plane[0];
      this.planarUboF32[17] = activePlanar.plane[1];
      this.planarUboF32[18] = activePlanar.plane[2];
      this.planarUboF32[19] = activePlanar.plane[3];
      this.planarUboF32[20] = activePlanar.capture[0];
      this.planarUboF32[21] = activePlanar.capture[1];
      this.planarUboF32[22] = activePlanar.capture[2];
      this.planarUboF32[23] = activePlanar.capture[3];
      this.planarUboF32[24] = activePlanar.receiverFade[0];
      this.planarUboF32[25] = activePlanar.receiverFade[1];
      this.planarUboF32[26] = activePlanar.receiverFade[2];
      this.planarUboF32[27] = activePlanar.receiverFade[3];
    }
    if (this.planarUbo !== undefined) {
      assets.writeBuffer(this.planarUbo, 0, this.planarUboBytes);
    }
    return planarTexId;
  }

  private buildCustomBindings(
    opaqueDepthTexId: TextureId,
    planarTexId: TextureId,
  ): readonly KernelStandardMaterialCustomBinding[] | undefined {
    if (
      this.dynRecordsBuf === undefined ||
      this.mediumFrameUbo === undefined ||
      this.dynRangesBuf === undefined ||
      this.planarUbo === undefined
    ) {
      return undefined;
    }
    return [
      { binding: MEDIUM_OPAQUE_DEPTH_BINDING, kind: 'texture', textureId: opaqueDepthTexId },
      { binding: MEDIUM_DYN_RECORDS_BINDING, kind: 'buffer', bufferId: this.dynRecordsBuf },
      { binding: MEDIUM_FRAME_UNIFORM_BINDING, kind: 'buffer', bufferId: this.mediumFrameUbo },
      { binding: MEDIUM_DYN_RANGES_BINDING, kind: 'buffer', bufferId: this.dynRangesBuf },
      { binding: MEDIUM_PLANAR_TEXTURE_BINDING, kind: 'texture', textureId: planarTexId },
      { binding: MEDIUM_PLANAR_UNIFORM_BINDING, kind: 'buffer', bufferId: this.planarUbo },
    ];
  }

  getStats(): SurfaceDynamicInputStats {
    const liveBufferBytes =
      this.dynRecordsCapBytes +
      this.dynRangesCapSlots * 16 +
      (this.mediumFrameUbo !== undefined ? MEDIUM_FRAME_UBO_BYTES : 0) +
      (this.planarUbo !== undefined ? PLANAR_UNIFORM_BYTES : 0);
    return {
      active: this.currentFrame !== undefined,
      hasSingleLayerMedium: this.lastHasMedium,
      mediumMaterialCount: this.lastMediumMaterialCount,
      surfaceFrameRangeBuilds: this.surfaceFrameRangeBuilds,
      surfaceFrameMemberScans: this.surfaceFrameMemberScans,
      surfaceFrameRowAllocations: this.surfaceFrameRowAllocations,
      lastUploadedBytes: this.lastUploadedBytes,
      lastRangeCount: this.lastRangeCount,
      lastProjectionRevision: this.lastProjectionRevision,
      liveBufferBytes,
      peakBufferBytes: Math.max(this.peakBufferBytes, liveBufferBytes),
      memberIds: this.lastMemberIds,
    };
  }

  dispose(assets: KernelAssetApi & KernelOwnedAssetApi): void {
    if (this.dynRecordsBuf !== undefined) {
      assets.destroyBuffer(this.dynRecordsBuf);
      this.dynRecordsBuf = undefined;
    }
    if (this.dynRangesBuf !== undefined) {
      assets.destroyBuffer(this.dynRangesBuf);
      this.dynRangesBuf = undefined;
    }
    if (this.mediumFrameUbo !== undefined) {
      assets.destroyBuffer(this.mediumFrameUbo);
      this.mediumFrameUbo = undefined;
    }
    if (this.planarUbo !== undefined) {
      assets.destroyBuffer(this.planarUbo);
      this.planarUbo = undefined;
    }
    if (this.planarFallbackTex !== undefined) {
      assets.destroyTexture(this.planarFallbackTex);
      this.planarFallbackTex = undefined;
    }
    this.dynRecordsCapBytes = 0;
    this.dynRangesCapSlots = 0;
    this.currentFrame = undefined;
    this.lastPageIdentity = '';
    this.lastProjectionRevision = -1;
    this.lastRangeSignature = '';
    this.lastMemberIds = Object.freeze([]);
  }
}
