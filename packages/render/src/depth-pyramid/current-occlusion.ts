import type { RhiDevice, Texture, TextureView } from '@forgeax/engine-rhi';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage.js';
import type { DepthPyramidPlan } from './plan.js';

/**
 * Per-view persistent copy of the previous frame's HZB pyramid used for GPU
 * occlusion culling across frames. Explicitly disposable so iOS/mobile memory
 * pressure (`trimPoolTextures()` / view retirement) releases GPU bytes promptly.
 */
export class CurrentOcclusionDepth {
  private device: RhiDevice | undefined;
  private texture: Texture | undefined;
  private pyramidView: TextureView | undefined;
  private width = 0;
  private height = 0;
  private mipLevelCount = 0;

  ensure(device: RhiDevice, plan: DepthPyramidPlan): Texture | undefined {
    if (
      this.device === device &&
      this.texture !== undefined &&
      this.width === plan.extent.width &&
      this.height === plan.extent.height &&
      this.mipLevelCount === plan.mipLevelCount
    ) {
      return this.texture;
    }
    this.dispose();
    const created = device.createTexture({
      label: 'hzb-occlusion-history',
      format: plan.format,
      size: { width: plan.extent.width, height: plan.extent.height, depthOrArrayLayers: 1 },
      mipLevelCount: plan.mipLevelCount,
      usage: GPU_TEXTURE_USAGE_COPY_DST | GPU_TEXTURE_USAGE_TEXTURE_BINDING,
    });
    if (!created.ok) return undefined;
    const view = device.createTextureView(created.value, {
      label: 'hzb-occlusion-history.view',
      dimension: '2d',
    });
    if (!view.ok) {
      device.destroyTexture(created.value);
      return undefined;
    }
    this.device = device;
    this.texture = created.value;
    this.pyramidView = view.value;
    this.width = plan.extent.width;
    this.height = plan.extent.height;
    this.mipLevelCount = plan.mipLevelCount;
    return this.texture;
  }

  get view(): TextureView | undefined {
    return this.pyramidView;
  }

  dispose(): void {
    if (this.device !== undefined && this.texture !== undefined) {
      this.device.destroyTexture(this.texture);
    }
    this.device = undefined;
    this.texture = undefined;
    this.pyramidView = undefined;
    this.width = 0;
    this.height = 0;
    this.mipLevelCount = 0;
  }
}
