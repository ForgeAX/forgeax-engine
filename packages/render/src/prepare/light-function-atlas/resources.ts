// @forgeax/engine-render — Persistent GPU resource pool for the Light Function Atlas.
//
// Owns:
// - Physical 2D Atlas texture (reused across frames; recreated only on format/edgeSize/slotRes change)
// - 1x1 white fallback texture for unused/empty frames
// - 80B/light `LightFunctionAtlasLightInfo` SSBO (32-light growth step; zero sentinel at index 0)
// - 256B/slot dynamic-offset bake uniform buffer + cached `@group(0)` BGL & BindGroup
// - Frame-level multi-view guard so multi-view frames bake once in view 0 and read in subsequent views

import type {
  BindGroup,
  BindGroupLayout,
  Buffer,
  RhiDevice,
  Texture,
  TextureView,
} from '@forgeax/engine-rhi';
import type { LightFunctionAtlasFormat } from '@forgeax/engine-types';
import { bgBuf, bglBuf, STAGE_F } from '../../assembly/bgl-helpers';
import type { LightFunctionAtlasSlotResolution } from '../../components/light-function';
import {
  LIGHT_FUNCTION_BAKE_UBO_MIN_BINDING_BYTES,
  LIGHT_FUNCTION_BAKE_UBO_STRIDE_BYTES,
  LIGHT_FUNCTION_BAKE_UBO_STRIDE_FLOATS,
  LIGHT_FUNCTION_INFO_STEP_LIGHTS,
  LIGHT_FUNCTION_INFO_STRIDE_BYTES,
  LIGHT_FUNCTION_INFO_STRIDE_FLOATS,
  type LightFunctionInfoSceneOrder,
  lightFunctionInfoBufferLightCapacity,
  packLightFunctionBakeUniforms,
  packLightFunctionInfoBuffer,
} from '../../record/light-function-atlas';
import type { LightFunctionAtlasFramePlan } from './types';

// WebGPU usage flags (kept numeric to stay decoupled from ambient browser globals).
const TEX_USAGE_COPY_SRC = 0x01;
const TEX_USAGE_COPY_DST = 0x02;
const TEX_USAGE_TEXTURE_BINDING = 0x04;
const TEX_USAGE_RENDER_ATTACHMENT = 0x10;
const BUF_USAGE_COPY_DST = 0x08;
const BUF_USAGE_UNIFORM = 0x40;
const BUF_USAGE_STORAGE = 0x80;

const INITIAL_BAKE_SLOT_CAPACITY = 16;

export interface LightFunctionAtlasBindingViews {
  readonly atlasTexture: Texture;
  readonly atlasView: TextureView;
  readonly infoBuffer: Buffer;
  readonly infoBufferByteSize: number;
}

/**
 * Device-owned GPU resource pool for Light Function Atlas baking and sampling.
 * Created lazily on first device setup and destroyed on device disposal/loss.
 */
export class LightFunctionAtlasGpuResources {
  private readonly fallbackTexture: Texture;
  private readonly fallbackView: TextureView;
  private readonly bakeBindGroupLayout: BindGroupLayout;

  private atlasTexture: Texture | undefined;
  private atlasView: TextureView | undefined;
  private atlasFormat: LightFunctionAtlasFormat | undefined;
  private atlasResolution = 0;

  private infoBuffer: Buffer;
  private infoCapacityLights: number;
  private infoStaging: Float32Array;

  private bakeUniformBuffer: Buffer;
  private bakeUniformCapacitySlots: number;
  private bakeUniformStaging: Float32Array;
  private bakeBindGroup: BindGroup;

  private lastPreparedFrameNumber = -1;
  private lastPreparedFormat: LightFunctionAtlasFormat | undefined;
  private lastPreparedResolution = 0;
  private lastPreparedTimeSeconds = Number.NaN;
  private lastPreparedInfoWords = 0;
  private readonly lastPreparedInfoSnapshot = new Uint32Array(
    INITIAL_BAKE_SLOT_CAPACITY * LIGHT_FUNCTION_INFO_STRIDE_FLOATS * 2,
  );
  private lastPreparedInfoSnapshotCap =
    INITIAL_BAKE_SLOT_CAPACITY * LIGHT_FUNCTION_INFO_STRIDE_FLOATS * 2;
  private lastPreparedInfoExtra: Uint32Array | undefined;
  private readonly lastPreparedSlotMaterials: number[] = [];
  private readonly lastPreparedSlotEntities: number[] = [];

  private lastBakedFrameNumber = -1;
  private lastBakedFormat: LightFunctionAtlasFormat | undefined;
  private lastBakedResolution = 0;
  private disposed = false;

  constructor(private readonly device: RhiDevice) {
    // 1x1 white rgba8unorm sentinel texture for disabled/empty frames
    this.fallbackTexture = device
      .createTexture({
        label: 'light-function-atlas-white-fallback',
        size: { width: 1, height: 1, depthOrArrayLayers: 1 },
        mipLevelCount: 1,
        sampleCount: 1,
        dimension: '2d',
        format: 'rgba8unorm',
        usage:
          TEX_USAGE_RENDER_ATTACHMENT |
          TEX_USAGE_TEXTURE_BINDING |
          TEX_USAGE_COPY_SRC |
          TEX_USAGE_COPY_DST,
      })
      .unwrap();
    device.queue
      .writeTexture(
        { texture: this.fallbackTexture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        new Uint8Array([255, 255, 255, 255]),
        { offset: 0, bytesPerRow: 4, rowsPerImage: 1 },
        { width: 1, height: 1, depthOrArrayLayers: 1 },
      )
      .unwrap();
    this.fallbackView = device
      .createTextureView(this.fallbackTexture, { dimension: '2d' })
      .unwrap();

    // Persistent 80B/light SSBO starting at 32-light step (slot 0 zeroed sentinel)
    this.infoCapacityLights = LIGHT_FUNCTION_INFO_STEP_LIGHTS;
    this.infoStaging = new Float32Array(
      this.infoCapacityLights * LIGHT_FUNCTION_INFO_STRIDE_FLOATS,
    );
    this.infoBuffer = this.createInfoBuffer(this.infoCapacityLights);

    // Persistent dynamic-offset bake uniform buffer + group(0) layout
    this.bakeBindGroupLayout = device
      .createBindGroupLayout({
        label: 'light-function-bake-bgl',
        entries: [bglBuf(0, STAGE_F, 'uniform', true, LIGHT_FUNCTION_BAKE_UBO_MIN_BINDING_BYTES)],
      })
      .unwrap();

    this.bakeUniformCapacitySlots = INITIAL_BAKE_SLOT_CAPACITY;
    this.bakeUniformStaging = new Float32Array(
      this.bakeUniformCapacitySlots * LIGHT_FUNCTION_BAKE_UBO_STRIDE_FLOATS,
    );
    this.bakeUniformBuffer = this.createBakeUniformBuffer(this.bakeUniformCapacitySlots);
    this.bakeBindGroup = this.createBakeBindGroup(this.bakeUniformBuffer);
  }

  get group0BakeBindGroupLayout(): BindGroupLayout {
    return this.bakeBindGroupLayout;
  }

  get group0BakeBindGroup(): BindGroup {
    return this.bakeBindGroup;
  }

  get fallbackAtlasTexture(): Texture {
    return this.fallbackTexture;
  }

  get fallbackAtlasView(): TextureView {
    return this.fallbackView;
  }

  get currentInfoBuffer(): Buffer {
    return this.infoBuffer;
  }

  get currentInfoBufferByteSize(): number {
    return this.infoCapacityLights * LIGHT_FUNCTION_INFO_STRIDE_BYTES;
  }

  /**
   * Ensure physical Atlas texture matches `format` and `edgeSize * slotResolution`.
   * Reuses the existing texture across frames when unchanged.
   */
  ensureAtlasTexture(
    format: LightFunctionAtlasFormat,
    edgeSize: number,
    slotResolution: LightFunctionAtlasSlotResolution,
  ): { readonly texture: Texture; readonly view: TextureView } {
    const resolution = edgeSize * slotResolution;
    if (
      this.atlasTexture !== undefined &&
      this.atlasView !== undefined &&
      this.atlasFormat === format &&
      this.atlasResolution === resolution
    ) {
      return { texture: this.atlasTexture, view: this.atlasView };
    }
    if (this.atlasTexture !== undefined) {
      this.device.destroyTexture(this.atlasTexture);
    }
    const texture = this.device
      .createTexture({
        label: `light-function-atlas-${format}-${resolution}`,
        size: { width: resolution, height: resolution, depthOrArrayLayers: 1 },
        mipLevelCount: 1,
        sampleCount: 1,
        dimension: '2d',
        format,
        usage: TEX_USAGE_RENDER_ATTACHMENT | TEX_USAGE_TEXTURE_BINDING | TEX_USAGE_COPY_SRC,
      })
      .unwrap();
    const view = this.device.createTextureView(texture, { dimension: '2d' }).unwrap();
    this.atlasTexture = texture;
    this.atlasView = view;
    this.atlasFormat = format;
    this.atlasResolution = resolution;
    // Recreating the physical Atlas invalidates any multi-view reuse guard for this frame.
    this.lastPreparedFrameNumber = -1;
    this.lastBakedFrameNumber = -1;
    return { texture, view };
  }

  /**
   * Upload the 80B/light SSBO and (when active) the 256B/slot bake UBO for `plan`.
   * Returns the binding views to attach to View `@group(0) @binding(41..42)` and
   * whether this view should execute `light-function-atlas-bake` (multi-view guard).
   */
  prepareForFrame(
    frameNumber: number,
    plan: LightFunctionAtlasFramePlan,
    frameTimeSeconds: number,
    sceneOrder?: LightFunctionInfoSceneOrder,
  ): {
    readonly bindings: LightFunctionAtlasBindingViews;
    readonly shouldBake: boolean;
    readonly atlasTarget: { readonly texture: Texture; readonly view: TextureView } | undefined;
  } {
    if (!plan.enabled || plan.degraded || plan.slotsToBake.length === 0) {
      // Ensure slot 0 sentinel is zeroed; no Atlas allocation or bake needed.
      return {
        bindings: {
          atlasTexture: this.fallbackTexture,
          atlasView: this.fallbackView,
          infoBuffer: this.infoBuffer,
          infoBufferByteSize: this.currentInfoBufferByteSize,
        },
        shouldBake: false,
        atlasTarget: undefined,
      };
    }

    const atlasTarget = this.ensureAtlasTexture(plan.format, plan.edgeSize, plan.slotResolution);

    // Pack into CPU staging first to check whether an earlier view in the same
    // frame already uploaded identical slot & per-light records.
    const neededLights = lightFunctionInfoBufferLightCapacity(
      sceneOrder?.lightCount ?? plan.lightRecords.length,
    );
    if (neededLights > this.infoCapacityLights) {
      this.device.destroyBuffer(this.infoBuffer);
      this.infoCapacityLights = neededLights;
      this.infoStaging = new Float32Array(
        this.infoCapacityLights * LIGHT_FUNCTION_INFO_STRIDE_FLOATS,
      );
      this.infoBuffer = this.createInfoBuffer(this.infoCapacityLights);
      this.lastPreparedFrameNumber = -1;
    }
    const packedInfo = packLightFunctionInfoBuffer(plan.lightRecords, this.infoStaging, sceneOrder);
    const infoWords = packedInfo.byteLength >>> 2;
    const stagingWords = new Uint32Array(
      packedInfo.floats.buffer,
      packedInfo.floats.byteOffset,
      infoWords,
    );

    const sameBakeInputs =
      this.lastPreparedFrameNumber === frameNumber &&
      this.lastPreparedFormat === plan.format &&
      this.lastPreparedResolution === plan.atlasResolution &&
      Object.is(this.lastPreparedTimeSeconds, frameTimeSeconds) &&
      this.matchesPreparedSlots(plan.slotsToBake);
    const samePreparedFrame = sameBakeInputs && this.matchesPreparedInfo(stagingWords, infoWords);

    if (!samePreparedFrame) {
      // If an earlier view already baked this frameNumber with a different slot
      // assignment, invalidate the bake guard so the new infoBuffer never samples
      // stale Atlas slots.
      if (!sameBakeInputs && this.lastBakedFrameNumber === frameNumber) {
        this.lastBakedFrameNumber = -1;
      }

      this.device.queue
        .writeBuffer(this.infoBuffer, 0, packedInfo.floats.subarray(0, infoWords))
        .unwrap();

      const neededSlots = Math.max(INITIAL_BAKE_SLOT_CAPACITY, plan.slotsToBake.length);
      if (neededSlots > this.bakeUniformCapacitySlots) {
        this.device.destroyBuffer(this.bakeUniformBuffer);
        this.bakeUniformCapacitySlots = neededSlots;
        this.bakeUniformStaging = new Float32Array(
          this.bakeUniformCapacitySlots * LIGHT_FUNCTION_BAKE_UBO_STRIDE_FLOATS,
        );
        this.bakeUniformBuffer = this.createBakeUniformBuffer(this.bakeUniformCapacitySlots);
        this.bakeBindGroup = this.createBakeBindGroup(this.bakeUniformBuffer);
      }
      const packedBake = packLightFunctionBakeUniforms(
        plan.slotsToBake,
        frameTimeSeconds,
        plan.formatFlags,
        this.bakeUniformStaging,
      );
      this.device.queue
        .writeBuffer(
          this.bakeUniformBuffer,
          0,
          packedBake.floats.subarray(0, packedBake.byteLength / 4),
        )
        .unwrap();

      this.recordPreparedState(
        frameNumber,
        plan.format,
        plan.atlasResolution,
        frameTimeSeconds,
        plan.slotsToBake,
        stagingWords,
        infoWords,
      );
    }

    return {
      bindings: {
        atlasTexture: atlasTarget.texture,
        atlasView: atlasTarget.view,
        infoBuffer: this.infoBuffer,
        infoBufferByteSize: packedInfo.byteLength,
      },
      shouldBake: !this.isBakedForFrame(frameNumber, plan.format, plan.atlasResolution),
      atlasTarget,
    };
  }

  /** Whether `light-function-atlas-bake` has already encoded for `frameNumber` at matching target shape. */
  isBakedForFrame(
    frameNumber: number,
    format: LightFunctionAtlasFormat,
    resolution: number,
  ): boolean {
    return (
      this.lastBakedFrameNumber === frameNumber &&
      this.lastBakedFormat === format &&
      this.lastBakedResolution === resolution
    );
  }

  /** Record that `light-function-atlas-bake` has encoded for `frameNumber`. */
  markBaked(frameNumber: number, format: LightFunctionAtlasFormat, resolution: number): void {
    this.lastBakedFrameNumber = frameNumber;
    this.lastBakedFormat = format;
    this.lastBakedResolution = resolution;
  }

  private matchesPreparedSlots(
    slots: readonly LightFunctionAtlasFramePlan['slotsToBake'][number][],
  ): boolean {
    if (slots.length !== this.lastPreparedSlotMaterials.length) return false;
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      if (
        slot === undefined ||
        slot.materialHandle !== this.lastPreparedSlotMaterials[i] ||
        slot.primaryEntityKey !== this.lastPreparedSlotEntities[i]
      ) {
        return false;
      }
    }
    return true;
  }

  private matchesPreparedInfo(words: Uint32Array, wordCount: number): boolean {
    if (wordCount !== this.lastPreparedInfoWords) return false;
    const saved =
      wordCount <= this.lastPreparedInfoSnapshotCap
        ? this.lastPreparedInfoSnapshot
        : this.lastPreparedInfoExtra;
    if (saved === undefined || saved.length < wordCount) return false;
    for (let i = 0; i < wordCount; i += 1) {
      if (words[i] !== saved[i]) return false;
    }
    return true;
  }

  private recordPreparedState(
    frameNumber: number,
    format: LightFunctionAtlasFormat,
    resolution: number,
    frameTimeSeconds: number,
    slots: readonly LightFunctionAtlasFramePlan['slotsToBake'][number][],
    words: Uint32Array,
    wordCount: number,
  ): void {
    this.lastPreparedFrameNumber = frameNumber;
    this.lastPreparedFormat = format;
    this.lastPreparedResolution = resolution;
    this.lastPreparedTimeSeconds = frameTimeSeconds;
    this.lastPreparedSlotMaterials.length = slots.length;
    this.lastPreparedSlotEntities.length = slots.length;
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      this.lastPreparedSlotMaterials[i] = slot?.materialHandle ?? 0;
      this.lastPreparedSlotEntities[i] = slot?.primaryEntityKey ?? 0;
    }
    this.lastPreparedInfoWords = wordCount;
    if (wordCount <= this.lastPreparedInfoSnapshotCap) {
      this.lastPreparedInfoSnapshot.set(words.subarray(0, wordCount));
    } else {
      if (
        this.lastPreparedInfoExtra === undefined ||
        this.lastPreparedInfoExtra.length < wordCount
      ) {
        this.lastPreparedInfoExtra = new Uint32Array(wordCount);
      }
      this.lastPreparedInfoExtra.set(words.subarray(0, wordCount));
    }
  }

  /** Current live physical Atlas view for zero-copy Debug PiP (or undefined if unallocated). */
  get liveAtlasView(): TextureView | undefined {
    return this.atlasView;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.atlasTexture !== undefined) {
      this.device.destroyTexture(this.atlasTexture);
    }
    this.atlasTexture = undefined;
    this.atlasView = undefined;
    this.device.destroyTexture(this.fallbackTexture);
    this.device.destroyBuffer(this.infoBuffer);
    this.device.destroyBuffer(this.bakeUniformBuffer);
  }

  private createInfoBuffer(capacityLights: number): Buffer {
    return this.device
      .createBuffer({
        label: `light-function-info-ssbo-${capacityLights}`,
        size: capacityLights * LIGHT_FUNCTION_INFO_STRIDE_BYTES,
        usage: BUF_USAGE_STORAGE | BUF_USAGE_COPY_DST,
      })
      .unwrap();
  }

  private createBakeUniformBuffer(capacitySlots: number): Buffer {
    return this.device
      .createBuffer({
        label: `light-function-bake-ubo-${capacitySlots}`,
        size: capacitySlots * LIGHT_FUNCTION_BAKE_UBO_STRIDE_BYTES,
        usage: BUF_USAGE_UNIFORM | BUF_USAGE_COPY_DST,
      })
      .unwrap();
  }

  private createBakeBindGroup(buffer: Buffer): BindGroup {
    return this.device
      .createBindGroup({
        label: 'light-function-bake-bg',
        layout: this.bakeBindGroupLayout,
        entries: [bgBuf(0, buffer, 0, LIGHT_FUNCTION_BAKE_UBO_MIN_BINDING_BYTES)],
      })
      .unwrap();
  }
}
