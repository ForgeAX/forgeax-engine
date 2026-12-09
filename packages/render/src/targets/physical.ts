import type { RhiDevice, Texture, TextureView } from '@forgeax/engine-rhi';
import type { RenderTargetDescriptor } from './contracts';

/**
 * Renderer-private physical storage for one logical target generation.
 *
 * `layerViews[layer]` is the color attachment for one writable layer (cube
 * face, array layer, or 3D depth slice). For `3d`, every entry is the same
 * mip-0 `3d` view and the writer selects the slice with the attachment's
 * `depthSlice`; other shapes use a single-layer `2d` view per layer. One
 * transient depth attachment is shared by every layer write: each write
 * clears it, so its contents never outlive one pass.
 */
export interface RenderTargetPhysical {
  readonly mipAttachments?: Map<number, RenderTargetPhysical>;
  readonly allocation?: { bytes: number; readonly limit: number };
  readonly device: RhiDevice;
  readonly sampledDepth?: true;
  readonly generation: number;
  readonly descriptor: RenderTargetDescriptor;
  readonly texture: Texture;
  readonly view: TextureView;
  readonly mipViews: readonly TextureView[];
  readonly colorTextures: readonly Texture[];
  readonly layerViews: readonly TextureView[];
  readonly depthTexture: Texture;
  readonly depthView: TextureView;
  /** The depth a material samples: the depth itself, or a multisampled target's resolve. */
  readonly depthSampleView?: TextureView;
  /** A multisampled sampled depth: its depth-only source and single-sample resolve. */
  readonly depthResolve?: {
    readonly source: TextureView;
    readonly texture: Texture;
    readonly attachment: TextureView;
  };
  readonly resolveTexture?: Texture;
  readonly resolveView: TextureView;
  readonly resolveLayerViews: readonly TextureView[];
}
