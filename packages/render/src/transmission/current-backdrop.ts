import type { RhiDevice, Texture, TextureFormat, TextureView } from '@forgeax/engine-rhi';
import { mipDimension, numMipLevels, textureFormatBlock } from '@forgeax/engine-types';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';

export interface NativeMaterialView {
  readonly view: TextureView;
  readonly currentTextureView: () => TextureView | undefined;
}

export interface ViewTargetTexture {
  readonly texture: Texture;
  readonly bytes: number;
}

export interface GpuResourceAllocationLedgerInspection {
  readonly successfulAllocationCount: number;
  readonly liveBytes: number;
  readonly failedAllocationRollbacks: number;
  readonly pendingRetirementBytes: number;
}

export class GpuResourceAllocationLedger {
  private successfulAllocationCount = 0;
  private liveBytes = 0;
  private failedAllocationRollbacks = 0;
  private pendingRetirementBytes = 0;

  recordAllocated(bytes: number): void {
    this.successfulAllocationCount += 1;
    this.liveBytes += bytes;
  }

  recordRollback(bytes: number): void {
    this.failedAllocationRollbacks += 1;
    this.liveBytes = Math.max(0, this.liveBytes - bytes);
  }

  recordRetiring(bytes: number): void {
    this.liveBytes = Math.max(0, this.liveBytes - bytes);
    this.pendingRetirementBytes += bytes;
  }

  recordRetired(bytes: number): void {
    this.pendingRetirementBytes = Math.max(0, this.pendingRetirementBytes - bytes);
  }

  inspect(): GpuResourceAllocationLedgerInspection {
    return {
      successfulAllocationCount: this.successfulAllocationCount,
      liveBytes: this.liveBytes,
      failedAllocationRollbacks: this.failedAllocationRollbacks,
      pendingRetirementBytes: this.pendingRetirementBytes,
    };
  }
}

export class ViewTargetTextures {
  constructor(
    readonly device: RhiDevice,
    private readonly ledger: GpuResourceAllocationLedger,
    private readonly onFence: (release: () => void) => void = (release) => {
      void this.device.queue.onSubmittedWorkDone().then(release, release);
    },
  ) {}

  allocate(
    label: string,
    width: number,
    height: number,
    format: TextureFormat,
    usage: number,
    mipLevelCount: number,
  ): ViewTargetTexture {
    const texture = this.device
      .createTexture({
        label,
        size: { width, height, depthOrArrayLayers: 1 },
        format,
        usage,
        mipLevelCount,
      })
      .unwrap();
    const bpp = textureFormatBlock(format).bytesPerBlock;
    let bytes = 0;
    for (let m = 0; m < mipLevelCount; m++) {
      bytes += mipDimension(width, m) * mipDimension(height, m) * bpp;
    }
    this.ledger.recordAllocated(bytes);
    return { texture, bytes };
  }

  rollback(target: ViewTargetTexture): void {
    this.device.destroyTexture(target.texture);
    this.ledger.recordRollback(target.bytes);
  }

  retire(target: ViewTargetTexture): void {
    this.ledger.recordRetiring(target.bytes);
    let released = false;
    this.onFence(() => {
      if (released) return;
      released = true;
      this.device.destroyTexture(target.texture);
      this.ledger.recordRetired(target.bytes);
    });
  }
}

interface BackdropImage {
  readonly width: number;
  readonly height: number;
  readonly format: TextureFormat;
  readonly levels: number;
  readonly color: ViewTargetTexture;
  readonly scratch: ViewTargetTexture | undefined;
  readonly base: NativeMaterialView;
  readonly chain: NativeMaterialView;
  readonly sources: TextureView[];
  readonly destinations: TextureView[];
}

/** A view needs one backdrop even when backs and fronts each take a snapshot:
 * those copies and consuming draws are ordered commands on the same encoder. */
export class CurrentTransmissionTargets {
  private image: BackdropImage | undefined;
  private usedLevels = 0;
  private copiedScene = false;

  constructor(private readonly textures: ViewTargetTextures) {}

  begin(): void {
    this.usedLevels = 0;
    this.copiedScene = false;
  }
  finish(): void {
    if (this.usedLevels === 0) this.release();
  }
  get current(): BackdropImage | undefined {
    return this.usedLevels > 0 ? this.image : undefined;
  }

  get copied(): boolean | undefined {
    return this.usedLevels > 0 ? this.copiedScene : undefined;
  }

  noteCopy(): void {
    this.copiedScene = true;
  }

  get mipCount(): number {
    return this.usedLevels;
  }

  acquire(width: number, height: number, format: TextureFormat, rough: boolean): BackdropImage {
    const levels = rough ? numMipLevels({ width, height }) : 1;
    let image = this.image;
    if (
      image === undefined ||
      image.width !== width ||
      image.height !== height ||
      image.format !== format ||
      image.levels < levels
    ) {
      const next = this.create(width, height, format, levels);
      this.release();
      this.image = next;
      image = next;
    }
    this.usedLevels = levels;
    return image;
  }

  private create(
    width: number,
    height: number,
    format: TextureFormat,
    levels: number,
  ): BackdropImage {
    const device = this.textures.device;
    const color = this.textures.allocate(
      'transmission-backdrop',
      width,
      height,
      format,
      GPU_TEXTURE_USAGE_COPY_DST |
        GPU_TEXTURE_USAGE_TEXTURE_BINDING |
        (format === 'rgba16float' ? GPU_TEXTURE_USAGE_RENDER_ATTACHMENT : 0),
      levels,
    );
    let scratch: ViewTargetTexture | undefined;
    try {
      const view = device.createTextureView(color.texture, { dimension: '2d' }).unwrap();
      const sources: TextureView[] = [];
      const destinations: TextureView[] = [];
      if (levels > 1) {
        scratch = this.textures.allocate(
          'transmission-backdrop-scratch',
          mipDimension(width, 1),
          mipDimension(height, 1),
          format,
          GPU_TEXTURE_USAGE_RENDER_ATTACHMENT | GPU_TEXTURE_USAGE_COPY_SRC,
          levels - 1,
        );
        for (let i = 0; i < levels - 1; i++) {
          const slice = { dimension: '2d' as const, baseMipLevel: i, mipLevelCount: 1 };
          sources.push(device.createTextureView(color.texture, slice).unwrap());
          destinations.push(device.createTextureView(scratch.texture, slice).unwrap());
        }
      }
      const binding = (view: TextureView): NativeMaterialView => ({
        view,
        currentTextureView: () => (this.image?.color === color ? view : undefined),
      });
      const chain = binding(view);
      return {
        width,
        height,
        format,
        levels,
        color,
        scratch,
        sources,
        destinations,
        base: sources[0] === undefined ? chain : binding(sources[0]),
        chain,
      };
    } catch (cause) {
      if (scratch !== undefined) this.textures.rollback(scratch);
      this.textures.rollback(color);
      throw cause;
    }
  }

  release(): void {
    const image = this.image;
    this.image = undefined;
    this.usedLevels = 0;
    if (image === undefined) return;
    this.textures.retire(image.color);
    if (image.scratch !== undefined) this.textures.retire(image.scratch);
  }
}
