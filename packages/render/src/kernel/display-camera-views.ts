import {
  type BindingSetId,
  type KernelError,
  type KernelGraphTextureHandle,
  type KernelRenderFeature,
  type KernelStandardPipelineFrame,
  type KernelStandardSceneRenderer,
  ok,
  type Result,
  type TextureId,
} from '@forgeax/engine-render-kernel';

const CAMERA_VIEW_COMPOSITE = 'kernel.camera-view-composite';

export interface KernelDisplayCameraView {
  readonly textureId: TextureId;
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  readonly pixelViewport: readonly [number, number, number, number];
}

/** Places completed camera views on the final display before its observation readback. */
export class KernelDisplayCameraViews {
  private views: readonly KernelDisplayCameraView[] = [];
  private installed = false;
  private active = false;

  constructor(private readonly renderer: KernelStandardSceneRenderer) {}

  configure(views: readonly KernelDisplayCameraView[] | undefined): Result<void, KernelError> {
    this.active = views !== undefined && views.length > 0;
    if (!this.active || views === undefined) return ok(undefined);
    const previous = this.views;
    this.views = views;
    if (
      this.installed &&
      previous.length === views.length &&
      views.every((view, index) => {
        const old = previous[index];
        return (
          old?.textureId === view.textureId &&
          old.width === view.width &&
          old.height === view.height &&
          old.format === view.format
        );
      })
    )
      return ok(undefined);

    this.dispose();
    const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
      name: CAMERA_VIEW_COMPOSITE,
      stage: 'after-post',
      install: (builder, targets) => {
        const textures: KernelGraphTextureHandle[] = [];
        for (const [index, view] of views.entries()) {
          const texture = builder.importTexture(
            `${CAMERA_VIEW_COMPOSITE}.${index}`,
            {
              format: view.format,
              width: view.width,
              height: view.height,
            },
            () => view.textureId,
          );
          if (!texture.ok) return texture;
          textures.push(texture.value);
        }
        const bindings: BindingSetId[] = [];
        const composited = builder.addRasterPass('camera-view-composite', {
          when: () => this.active,
          reads: textures,
          colorAttachments: [
            {
              target: targets.outputTarget,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 1],
            },
          ],
          prepare(_frame, resources) {
            bindings.length = 0;
            for (const texture of textures) {
              const binding = resources.beginBindingSet();
              resources.bindTexture(binding, 0, texture);
              binding.bindSampler(1, _frame.postSampler);
              bindings.push(binding.finish());
            }
          },
          encode: (pass, frame) => {
            for (const [i, view] of this.views.entries()) {
              const binding = bindings[i];
              if (binding === undefined) continue;
              const [x, y, w, h] = view.pixelViewport;
              pass.setViewport(x, y, w, h);
              pass.setScissor(x, y, w, h);
              pass.drawFullscreen(frame.shaders.presentBlitOutput, binding);
            }
          },
        });
        return composited.ok ? ok(undefined) : composited;
      },
    };
    const result = this.renderer.registerFeature(feature);
    this.installed = result.ok;
    return result;
  }

  dispose(): void {
    if (this.installed) this.renderer.unregisterFeature(CAMERA_VIEW_COMPOSITE);
    this.installed = false;
  }
}
