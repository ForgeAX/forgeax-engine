import type { KernelStandardPipelineFrame } from '@forgeax/engine-shader/kernel-frame';
import type { KernelOwnedAssetApi } from '../contract.js';
import { TEXTURE_FORMAT_RGBA8_UNORM } from '../dynamic-texture.js';
import type { KernelRenderFeature } from '../graph/types.js';
import type { BindingSetId, DynamicTextureId } from '../handles.js';

export interface NativeVideoDecoder {
  poll(timeMs: number): {
    readonly timeMs: number;
    readonly width: number;
    readonly height: number;
    readonly rgba: Uint8Array;
  } | null;
  pollIntoTexture?(
    timeMs: number,
    kernel: unknown,
    texId: number,
    revision: number,
  ): {
    readonly timeMs: number;
    readonly width: number;
    readonly height: number;
    readonly texId: number;
  } | null;
  close(): void;
}

/** A decoded, opaque video layer. Install before UI features to composite behind the UI. */
export class NativeVideoLayer {
  private texture: DynamicTextureId | undefined;
  private revision = 0;
  private width = 0;
  private height = 0;
  private readonly uniform = new Float32Array(8);
  private readonly uniformBytes = new Uint8Array(this.uniform.buffer);
  private decoder: NativeVideoDecoder | undefined;
  private playbackStart: number | undefined;
  private pausedAt: number | undefined;

  constructor(private readonly assets: KernelOwnedAssetApi) {}

  start(decoder: NativeVideoDecoder): void {
    this.stop();
    this.decoder = decoder;
  }

  stop(): void {
    this.decoder?.close();
    this.decoder = undefined;
    this.playbackStart = undefined;
    this.pausedAt = undefined;
    if (this.texture !== undefined) this.assets.destroyDynamicTexture(this.texture);
    this.texture = undefined;
  }

  get ready(): boolean {
    return this.texture !== undefined;
  }

  pause(nowMs: number): void {
    this.pausedAt ??= nowMs;
  }

  resume(nowMs: number): void {
    if (this.pausedAt === undefined) return;
    if (this.playbackStart !== undefined) this.playbackStart += nowMs - this.pausedAt;
    this.pausedAt = undefined;
  }

  /** Poll once per host tick using the same monotonic clock as the renderer. */
  update(nowMs: number): void {
    if (!this.decoder || this.pausedAt !== undefined) return;
    const frame = this.decoder.poll(
      this.playbackStart === undefined ? 0 : nowMs - this.playbackStart,
    );
    if (!frame) return;
    if (this.texture === undefined) {
      this.texture = this.assets
        .createDynamicTexture({
          width: frame.width,
          height: frame.height,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
        })
        .unwrap();
    }
    this.assets
      .uploadDynamicTexture(this.texture, ++this.revision, frame.width, frame.height, frame.rgba)
      .unwrap();
    this.playbackStart ??= nowMs;
    this.width = frame.width;
    this.height = frame.height;
  }

  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: 'native-video-layer',
    stage: 'before-present',
    install: (builder, targets) => {
      const target = targets.currentColor;
      if (target === undefined)
        throw new Error('Native video requires a color presentation target');
      let binding: BindingSetId | undefined;
      return builder.addRasterPass('native-video-cover', {
        colorAttachments: [{ target, loadOp: 'load', storeOp: 'store' }],
        prepare: (frame, recorder) => {
          binding = undefined;
          if (this.texture === undefined) return;
          const scale = Math.max(frame.width / this.width, frame.height / this.height);
          const width = this.width * scale;
          const height = this.height * scale;
          this.uniform.set([
            (1 - width / frame.width) / 2,
            (1 - height / frame.height) / 2,
            width / frame.width,
            height / frame.height,
            width,
            height,
            0,
            1,
          ]);
          const slice = recorder.writeUniform(this.uniformBytes);
          binding = recorder
            .beginBindingSet()
            .bindDynamicTexture(0, this.texture)
            .bindSampler(1, frame.postSampler)
            .bindUniformSlice(2, slice.offset, slice.length)
            .finish();
        },
        encode(pass, frame) {
          if (binding !== undefined) pass.drawFullscreen(frame.shaders.uiLayerOutput, binding);
        },
      });
    },
  };
}
