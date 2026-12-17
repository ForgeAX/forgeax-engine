import { RENDER_WGSL_ASSETS } from '@forgeax/engine-shader';
import { RendererContractFailureError } from '../errors/render';
import { type OutputColorSpace, renderOutputGamutWgsl } from '../output-color-space';
import type { RendererOptions } from '../render-contract';
import { bglTex, bgView, createFullscreenRenderPipeline, getOrInit, STAGE_F } from './bgl-helpers';
import { createGpuUiRaster, type UiRetire } from './gpu-ui-raster';

export type SurfaceUiFailureCode =
  | 'ui-paint-extent-mismatch'
  | 'ui-paint-invalid-bytes'
  | 'ui-raster-failed'
  | 'ui-device-operation-failed';

export interface SurfaceUiFailed {
  readonly kind: 'failed';
  readonly frame: number;
  readonly code: SurfaceUiFailureCode;
  readonly detail: string;
}

export type SurfaceUiOutcome =
  | {
      readonly kind: 'painted' | 'retained';
      readonly frame: number;
      readonly generation: number;
    }
  | SurfaceUiFailed;

export type SurfaceUiEncodeOutcome = { readonly kind: 'encoded' } | SurfaceUiFailed;

export interface UiCompositorHandle {
  readonly output: GPUTexture | undefined;
  readonly generation: number;
  recover(nextDevice: GPUDevice): Promise<void>;
  prepare(
    frame: number,
    timeMs: number,
    nextWidth: number,
    nextHeight: number,
    colorSpace: OutputColorSpace,
    capture: boolean,
  ): SurfaceUiOutcome;
  encode(
    frame: number,
    encoder: GPUCommandEncoder,
    surface: GPUTexture,
    clear: boolean,
    nativePassNames?: string[],
  ): SurfaceUiEncodeOutcome;
  dispose(): void;
}

let nextPassGeneration = 1;
function allocateRenderPassGeneration(): number {
  return nextPassGeneration++;
}

const SOURCE = RENDER_WGSL_ASSETS['assembly__ui_compositor/001'].replaceAll(
  '__FX_RTPL_0__',
  String(renderOutputGamutWgsl()),
);

function failureDetail(cause: unknown): string {
  if (cause instanceof RendererContractFailureError) return cause.detail.cause;
  return cause instanceof Error ? cause.message : String(cause);
}

/** Document data has no GPU authority; raster and composition belong to Renderer. */
export async function createUiCompositor(options: {
  readonly source: NonNullable<RendererOptions['ui']>;
  readonly device: GPUDevice;
  readonly format: GPUTextureFormat;
  readonly createShaderModule: (device: GPUDevice, source: string) => Promise<GPUShaderModule>;
  /** Releases `release` once the GPU work that may still read the resource completed. */
  readonly retire: UiRetire;
}): Promise<UiCompositorHandle> {
  let device = options.device;
  let module = await options.createShaderModule(device, SOURCE);
  const raster =
    options.source.kind === 'sparse-strips'
      ? await createGpuUiRaster({
          device,
          shaders: options.source.shaders,
          createShaderModule: options.createShaderModule,
          retire: options.retire,
        })
      : undefined;
  let layout: GPUBindGroupLayout | undefined;
  let texture: GPUTexture | undefined;
  let binding: GPUBindGroup | undefined;
  let width = 0;
  let height = 0;
  let pixels: Uint8Array | undefined;
  let uploaded = false;
  const pipelines = new Map<OutputColorSpace, GPURenderPipeline>();
  let color: OutputColorSpace | undefined;
  let layerPipeline: GPURenderPipeline | undefined;
  let preparedFrame: number | undefined;
  let generation = 0;
  let output: { texture: GPUTexture; view: GPUTextureView; binding: GPUBindGroup } | undefined;
  let presentPipeline: GPURenderPipeline | undefined;
  let disposed = false;

  function retireTexture(): void {
    const retired = texture;
    const owner = device;
    texture = undefined;
    binding = undefined;
    if (retired !== undefined && raster === undefined)
      options.retire(owner, () => retired.destroy());
  }

  function retireOutput(): void {
    const retired = output;
    const owner = device;
    output = undefined;
    if (retired !== undefined) options.retire(owner, () => retired.texture.destroy());
  }

  function resize(nextWidth: number, nextHeight: number): void {
    retireOutput();
    width = nextWidth;
    height = nextHeight;
    generation = 0;
  }

  type Painted = boolean | SurfaceUiFailed;
  const fail = (frame: number, code: SurfaceUiFailureCode, detail: string): SurfaceUiFailed => ({
    kind: 'failed',
    frame,
    code,
    detail,
  });

  function paintSparse(
    source: Extract<NonNullable<RendererOptions['ui']>, { kind: 'sparse-strips' }>,
    frame: number,
    timeMs: number,
    nextWidth: number,
    nextHeight: number,
  ): Painted {
    if (raster === undefined)
      return fail(frame, 'ui-raster-failed', 'UI GPU raster is not initialized');
    const changed = source.paint(timeMs, nextWidth, nextHeight);
    if (changed !== null) {
      if (changed.width !== nextWidth || changed.height !== nextHeight)
        return fail(
          frame,
          'ui-paint-extent-mismatch',
          'UI raster extent differs from the physical output',
        );
      try {
        raster.prepare(changed);
      } catch (cause) {
        return fail(frame, 'ui-raster-failed', failureDetail(cause));
      }
    }
    const nextTexture = raster.texture;
    if (width !== nextWidth || height !== nextHeight) resize(nextWidth, nextHeight);
    if (texture !== nextTexture) {
      binding = undefined;
      texture = nextTexture;
      generation = 0;
    }
    return changed !== null;
  }

  function paintRgba(
    source: Extract<NonNullable<RendererOptions['ui']>, { kind: 'rgba' }>,
    frame: number,
    timeMs: number,
    nextWidth: number,
    nextHeight: number,
  ): Painted {
    const changed = source.paint(timeMs, nextWidth, nextHeight);
    if (
      changed !== null &&
      (!(changed instanceof Uint8Array) || changed.length !== nextWidth * nextHeight * 4)
    ) {
      return fail(
        frame,
        'ui-paint-invalid-bytes',
        `UI paint must return tightly packed premultiplied sRGB RGBA8 matching the physical output extent: expected ${nextWidth} × ${nextHeight} (${nextWidth * nextHeight * 4} bytes), received ${Object.prototype.toString.call(changed)} (${ArrayBuffer.isView(changed) ? changed.byteLength : 'unknown'} bytes)`,
      );
    }
    try {
      if (width !== nextWidth || height !== nextHeight) {
        retireTexture();
        resize(nextWidth, nextHeight);
        pixels = undefined;
        uploaded = false;
      }
      if (changed !== null) {
        pixels ??= new Uint8Array(changed.byteLength);
        pixels.set(changed);
        uploaded = false;
      }
      if (pixels !== undefined && !uploaded) {
        texture ??= device.createTexture({
          label: 'screen-ui-pixels',
          size: { width, height, depthOrArrayLayers: 1 },
          format: 'rgba8unorm',
          usage: 0x02 | 0x04,
          textureBindingViewDimension: '2d',
        } as GPUTextureDescriptor);
        device.queue.writeTexture(
          { texture },
          pixels as BufferSource,
          { bytesPerRow: width * 4, rowsPerImage: height },
          { width, height, depthOrArrayLayers: 1 },
        );
        uploaded = true;
      }
    } catch (cause) {
      return fail(frame, 'ui-device-operation-failed', failureDetail(cause));
    }
    return changed !== null;
  }

  function pictureLayout(): GPUBindGroupLayout {
    layout ??= device.createBindGroupLayout({ entries: [bglTex(0, STAGE_F)] });
    return layout;
  }

  function pictureBinding(view: GPUTextureView): GPUBindGroup {
    return device.createBindGroup({ layout: pictureLayout(), entries: [bgView(0, view)] });
  }

  function createPipeline(colorSpace: OutputColorSpace, blend: boolean): GPURenderPipeline {
    const factor = {
      operation: 'add',
      srcFactor: 'one',
      dstFactor: 'one-minus-src-alpha',
    } as const;
    return createFullscreenRenderPipeline(device, {
      label: blend ? 'screen-ui-composite' : 'screen-ui-present',
      layout: device.createPipelineLayout({ bindGroupLayouts: [pictureLayout()] }),
      module,
      vertexEntry: 'vertex',
      fragmentEntry: colorSpace === 'srgb' ? 'srgb' : 'display_p3',
      targets: [
        {
          format: options.format,
          ...(blend ? { blend: { color: factor, alpha: factor } } : {}),
        },
      ],
    });
  }

  function prepareCommands(colorSpace: OutputColorSpace, capture: boolean): void {
    if (texture !== undefined) {
      layerPipeline = getOrInit(pipelines, colorSpace, () => createPipeline(colorSpace, true));
      binding ??= pictureBinding(texture.createView({ format: 'rgba8unorm' }));
    } else {
      layerPipeline = undefined;
    }
    const changeOutput = capture !== (output !== undefined);
    if (capture && output === undefined) {
      presentPipeline ??= createPipeline('srgb', false);
      const allocated = device.createTexture({
        label: 'screen-ui-output',
        format: options.format,
        size: { width, height, depthOrArrayLayers: 1 },
        usage: 0x10 | 0x04 | 0x01,
        textureBindingViewDimension: '2d',
      } as GPUTextureDescriptor);
      try {
        const view = allocated.createView({ format: options.format });
        output = { texture: allocated, view, binding: pictureBinding(view) };
      } catch (cause) {
        allocated.destroy();
        throw cause;
      }
    } else if (!capture && output !== undefined) {
      retireOutput();
    }
    if (generation === 0 || color !== colorSpace || changeOutput)
      generation = allocateRenderPassGeneration();
    color = colorSpace;
  }

  function drawLayer(pass: GPURenderPassEncoder): void {
    if (binding === undefined || layerPipeline === undefined) return;
    pass.setPipeline(layerPipeline);
    pass.setBindGroup(0, binding);
    pass.draw(3);
  }
  function present(pass: GPURenderPassEncoder): void {
    if (output === undefined || presentPipeline === undefined)
      throw new Error('Missing prepared UI output');
    pass.setPipeline(presentPipeline);
    pass.setBindGroup(0, output.binding);
    pass.draw(3);
  }

  return {
    get output() {
      return output?.texture;
    },
    get generation(): number {
      return generation;
    },
    async recover(nextDevice: GPUDevice): Promise<void> {
      const nextModule = await options.createShaderModule(nextDevice, SOURCE);
      if (disposed) return;
      preparedFrame = undefined;
      generation = 0;
      retireOutput();
      retireTexture();
      device = nextDevice;
      module = nextModule;
      layout = undefined;
      layerPipeline = undefined;
      pipelines.clear();
      presentPipeline = undefined;
      uploaded = false;
      await raster?.recover(nextDevice);
    },
    prepare(
      frame: number,
      timeMs: number,
      nextWidth: number,
      nextHeight: number,
      colorSpace: OutputColorSpace,
      capture: boolean,
    ): SurfaceUiOutcome {
      preparedFrame = undefined;
      if (disposed) return fail(frame, 'ui-device-operation-failed', 'UI compositor is disposed');
      const source = options.source;
      const painted =
        source.kind === 'sparse-strips'
          ? paintSparse(source, frame, timeMs, nextWidth, nextHeight)
          : paintRgba(source, frame, timeMs, nextWidth, nextHeight);
      if (typeof painted !== 'boolean') return painted;
      try {
        prepareCommands(colorSpace, capture);
      } catch (cause) {
        return fail(frame, 'ui-device-operation-failed', failureDetail(cause));
      }
      preparedFrame = frame;
      return { kind: painted ? 'painted' : 'retained', frame, generation };
    },
    encode(
      frame: number,
      encoder: GPUCommandEncoder,
      surface: GPUTexture,
      clear: boolean,
      nativePassNames?: string[],
    ): SurfaceUiEncodeOutcome {
      if (preparedFrame !== frame)
        return {
          kind: 'failed',
          frame,
          code: 'ui-raster-failed',
          detail: 'prepare the UI for this frame before encoding',
        };
      const first = nativePassNames?.length ?? 0;
      try {
        raster?.encode(encoder);
        const surfaceView = surface.createView({ format: options.format });
        const compositePass = encoder.beginRenderPass({
          label: 'screen-ui-composite',
          colorAttachments: [
            {
              view: output?.view ?? surfaceView,
              loadOp: clear ? 'clear' : 'load',
              storeOp: 'store',
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
            },
          ],
        });
        drawLayer(compositePass);
        compositePass.end();
        nativePassNames?.push('screen-ui-composite');
        if (output !== undefined) {
          const presentPass = encoder.beginRenderPass({
            label: 'screen-ui-present',
            colorAttachments: [
              {
                view: surfaceView,
                loadOp: 'clear',
                storeOp: 'store',
                clearValue: { r: 0, g: 0, b: 0, a: 1 },
              },
            ],
          });
          present(presentPass);
          presentPass.end();
          nativePassNames?.push('screen-ui-present');
        }
      } catch (cause) {
        if (nativePassNames !== undefined) nativePassNames.length = first;
        return { kind: 'failed', frame, code: 'ui-raster-failed', detail: failureDetail(cause) };
      }
      return { kind: 'encoded' };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      preparedFrame = undefined;
      generation = 0;
      retireOutput();
      retireTexture();
      pixels = undefined;
      presentPipeline = undefined;
      layerPipeline = undefined;
      layout = undefined;
      raster?.dispose();
      pipelines.clear();
    },
  };
}
