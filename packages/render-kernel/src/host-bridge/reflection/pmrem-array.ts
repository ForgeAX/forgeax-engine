import {
  type FrameRecorder,
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  MAX_SCENE_REFLECTION_PROBES,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
  type TextureFormatCode,
  type TextureId,
} from '../../core-index.js';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../contracts/gpu-texture-usage.js';
import { pmremExtent } from '../pmrem.js';

export interface PmremArrayPoolInspection {
  readonly activeBytes: number;
  readonly migrationBytes: number;
  readonly retiringBytes: number;
  readonly scratchBytes: number;
  readonly totalBytes: number;
  readonly classes: readonly {
    readonly key: string;
    readonly size: number;
    readonly capacity: number;
    readonly leasedLayers: number;
    readonly generation: number;
    readonly pendingGrowth: boolean;
  }[];
  readonly admissionFailure?: 'byte-budget' | 'layer-limit' | 'native-resource-failed';
}

/** Maximum simultaneous reflection probes housed in `ReflectionPmremArray` (Forward & Deferred). */
export const MAX_REFLECTION_PMREM_ARRAY_SLOTS = MAX_SCENE_REFLECTION_PROBES;

export interface ReflectionPmremArraySlot {
  readonly key: string;
  readonly layer: number;
  readonly arrayTextureId: TextureId;
  readonly previousLevelsTextureId: TextureId;
  readonly cubeSize: number;
  readonly width: number;
  readonly height: number;
}

export interface ReflectionPmremArrayInspection {
  readonly cubeSize: number;
  readonly width: number;
  readonly height: number;
  readonly format: 'rgba16float' | 'rgba8unorm';
  readonly capacity: number;
  readonly leasedSlots: number;
  readonly arrayTextureId: TextureId | undefined;
  readonly previousLevelsTextureId: TextureId | undefined;
}

/**
 * Kernel-ID 16-probe CubeUV PMREM `texture_2d_array<f32>` owner (`width = 3 * max(cubeSize, 112)`,
 * `height = 4 * cubeSize`) paired with a strictly distinct ping-pong `previousLevels` texture so
 * GPU raster progressive GGX prefiltering never aliases its render target on WebGPU or WebGL2.
 */
export class ReflectionPmremArray {
  readonly cubeSize: number;
  readonly extent: { readonly width: number; readonly height: number };
  readonly format: 'rgba16float' | 'rgba8unorm';
  readonly capacity: number;
  private arrayTextureId: TextureId | undefined;
  private previousLevelsTextureId: TextureId | undefined;
  private readonly slots = new Map<string, number>();
  private disposed = false;

  constructor(
    private readonly assets: KernelAssetApi & KernelOwnedAssetApi,
    options: {
      readonly cubeSize: number;
      readonly capacity?: number | undefined;
      readonly format?: GPUTextureFormat | undefined;
      readonly label?: string | undefined;
    },
  ) {
    this.cubeSize = Math.max(16, options.cubeSize | 0);
    this.extent = pmremExtent(this.cubeSize);
    this.format = options.format === 'rgba8unorm' ? 'rgba8unorm' : 'rgba16float';
    this.capacity = Math.max(
      1,
      Math.min(MAX_REFLECTION_PMREM_ARRAY_SLOTS, Math.floor(options.capacity ?? 16)),
    );
    const label = options.label ?? `reflection-pmrem-array.${this.cubeSize}`;
    const formatCode: TextureFormatCode =
      this.format === 'rgba16float' ? TEXTURE_FORMAT_RGBA16_FLOAT : TEXTURE_FORMAT_RGBA8_UNORM;

    const arrRes = this.assets.createTexture({
      width: this.extent.width,
      height: this.extent.height,
      arrayLayerCount: this.capacity,
      format: formatCode,
      usage:
        GPU_TEXTURE_USAGE_RENDER_ATTACHMENT |
        GPU_TEXTURE_USAGE_TEXTURE_BINDING |
        GPU_TEXTURE_USAGE_COPY_SRC |
        GPU_TEXTURE_USAGE_COPY_DST,
      label,
    });
    if (!arrRes.ok) return;

    const prevRes = this.assets.createTexture({
      width: this.extent.width,
      height: this.extent.height,
      arrayLayerCount: 1,
      format: formatCode,
      usage: GPU_TEXTURE_USAGE_TEXTURE_BINDING | GPU_TEXTURE_USAGE_COPY_DST,
      label: `${label}.previous-levels`,
    });
    if (!prevRes.ok) {
      this.assets.destroyTexture(arrRes.value);
      return;
    }

    this.arrayTextureId = arrRes.value;
    this.previousLevelsTextureId = prevRes.value;
  }

  get ready(): boolean {
    return (
      !this.disposed &&
      this.arrayTextureId !== undefined &&
      this.previousLevelsTextureId !== undefined &&
      this.arrayTextureId !== this.previousLevelsTextureId
    );
  }

  getTextureId(): TextureId | undefined {
    return this.arrayTextureId;
  }

  getPreviousLevelsTextureId(): TextureId | undefined {
    return this.previousLevelsTextureId;
  }

  acquireSlot(key: string): ReflectionPmremArraySlot | undefined {
    if (
      !this.ready ||
      this.arrayTextureId === undefined ||
      this.previousLevelsTextureId === undefined
    ) {
      return undefined;
    }
    const existing = this.slots.get(key);
    if (existing !== undefined) {
      return this.makeSlot(key, existing);
    }
    const occupied = new Set(this.slots.values());
    let layer = 0;
    while (occupied.has(layer)) layer += 1;
    if (layer >= this.capacity) return undefined;
    this.slots.set(key, layer);
    return this.makeSlot(key, layer);
  }

  getSlot(key: string): ReflectionPmremArraySlot | undefined {
    const layer = this.slots.get(key);
    return layer === undefined ? undefined : this.makeSlot(key, layer);
  }

  releaseSlot(key: string): boolean {
    return this.slots.delete(key);
  }

  /** Copies a completed CubeUV PMREM atlas texture into the owning probe slot layer. */
  copyAtlasToSlot(
    rec: FrameRecorder,
    srcAtlasTextureId: TextureId,
    slot: ReflectionPmremArraySlot,
    srcArrayLayer = 0,
  ): boolean {
    if (!this.ready || this.arrayTextureId === undefined) return false;
    if (srcAtlasTextureId === this.arrayTextureId && srcArrayLayer === slot.layer) return true;
    rec.copyTexture(
      srcAtlasTextureId,
      this.arrayTextureId,
      this.extent.width,
      this.extent.height,
      1,
      0,
      srcArrayLayer,
      0,
      slot.layer,
    );
    return true;
  }

  inspect(): ReflectionPmremArrayInspection {
    return {
      cubeSize: this.cubeSize,
      width: this.extent.width,
      height: this.extent.height,
      format: this.format,
      capacity: this.capacity,
      leasedSlots: this.slots.size,
      arrayTextureId: this.arrayTextureId,
      previousLevelsTextureId: this.previousLevelsTextureId,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.slots.clear();
    if (this.arrayTextureId !== undefined) {
      this.assets.destroyTexture(this.arrayTextureId);
      this.arrayTextureId = undefined;
    }
    if (this.previousLevelsTextureId !== undefined) {
      this.assets.destroyTexture(this.previousLevelsTextureId);
      this.previousLevelsTextureId = undefined;
    }
  }

  private makeSlot(key: string, layer: number): ReflectionPmremArraySlot {
    return {
      key,
      layer,
      arrayTextureId: this.arrayTextureId as TextureId,
      previousLevelsTextureId: this.previousLevelsTextureId as TextureId,
      cubeSize: this.cubeSize,
      width: this.extent.width,
      height: this.extent.height,
    };
  }
}
