import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { Renderer, RendererOptions } from '@forgeax/engine-render';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

export const GPU_FIXTURE_WIDTH = 128;
export const GPU_FIXTURE_HEIGHT = 128;

export interface GpuExtent {
  readonly width: number;
  readonly height: number;
}

export interface GpuRendererFixtureOptions extends GpuExtent {
  readonly rhi?: RendererOptions['rhi'];
  readonly gpuPassTiming?: RendererOptions['gpuPassTiming'];
  readonly standardProfile?: RendererOptions['standardProfile'];
  readonly ssrIdentity?: RendererOptions['ssrIdentity'];
  readonly shaderManifestUrl?: string;
  readonly rhiInstrumentation?: RendererOptions['rhiInstrumentation'];
}

const TEXTURE_USAGE_COPY_SRC = 0x01;
const TEXTURE_USAGE_RENDER_ATTACHMENT = 0x10;
const BUFFER_USAGE_MAP_READ = 0x0001;
const BUFFER_USAGE_COPY_DST = 0x0008;
const MAP_MODE_READ = 0x0001;

const engineManifest = await buildEngineShaderTemplateManifest();
export const GPU_ENGINE_MANIFEST_URL = shaderManifestUrl(engineManifest);

export interface GpuRendererFixture {
  readonly renderer: Renderer;
  readonly assets: AssetRegistry;
  readonly device: GPUDevice;
  readonly renderTarget: GPUTexture;
  readonly width: number;
  readonly height: number;
  readonly canvas: HTMLCanvasElement;
}

function validExtent(value: number): boolean {
  return Number.isInteger(value) && value > 0;
}

export function rowBytes(width: number): number {
  return Math.ceil((width * 4) / 256) * 256;
}

/**
 * Construct the production renderer against an offscreen WebGPU swap-chain.
 * The texture remains copyable so tests can inspect the submitted picture
 * without introducing a second render path.
 */
export async function createGpuRendererFixture(
  options: Partial<GpuRendererFixtureOptions> = {},
): Promise<GpuRendererFixture> {
  if (typeof globalThis.navigator?.gpu?.requestAdapter !== 'function') {
    throw new Error('GPU renderer fixture requires navigator.gpu');
  }
  const width = options.width ?? GPU_FIXTURE_WIDTH;
  const height = options.height ?? GPU_FIXTURE_HEIGHT;
  if (!validExtent(width) || !validExtent(height)) {
    throw new Error(
      `GPU renderer fixture requires positive integer extent, got ${width}x${height}`,
    );
  }

  let sharedDevice: GPUDevice | undefined;
  const originalRequestAdapter = globalThis.navigator.gpu.requestAdapter.bind(
    globalThis.navigator.gpu,
  );
  globalThis.navigator.gpu.requestAdapter = async (adapterOptions) => {
    const adapter = await originalRequestAdapter(adapterOptions);
    if (adapter === null) return adapter;
    const originalRequestDevice = adapter.requestDevice.bind(adapter);
    adapter.requestDevice = async (descriptor) => {
      const device = await originalRequestDevice(descriptor);
      sharedDevice ??= device;
      return device;
    };
    return adapter;
  };

  let renderTarget: GPUTexture | undefined;
  const ensureRenderTarget = (device: GPUDevice, format: GPUTextureFormat): GPUTexture => {
    if (
      renderTarget !== undefined &&
      renderTarget.width === canvas.width &&
      renderTarget.height === canvas.height
    )
      return renderTarget;
    renderTarget?.destroy();
    renderTarget = device.createTexture({
      size: { width: canvas.width, height: canvas.height, depthOrArrayLayers: 1 },
      format,
      usage: TEXTURE_USAGE_RENDER_ATTACHMENT | TEXTURE_USAGE_COPY_SRC,
      viewFormats: format === 'rgba8unorm' ? ['rgba8unorm-srgb'] : [],
    });
    return renderTarget;
  };

  const canvas = {
    width,
    height,
    getContext(kind: string): unknown {
      if (kind !== 'webgpu') return null;
      return {
        configure(descriptor: { device: GPUDevice; format?: GPUTextureFormat }) {
          ensureRenderTarget(descriptor.device, descriptor.format ?? 'rgba8unorm');
        },
        unconfigure() {},
        getCurrentTexture(): GPUTexture {
          if (sharedDevice === undefined) throw new Error('GPU fixture device was not captured');
          return ensureRenderTarget(sharedDevice, 'rgba8unorm');
        },
      };
    },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLCanvasElement;

  let host: Awaited<ReturnType<typeof constructRuntimeRendererHost>>;
  try {
    host = await constructRuntimeRendererHost(
      canvas,
      {
        ...(options.rhi === undefined ? {} : { rhi: options.rhi }),
        ...(options.gpuPassTiming === undefined ? {} : { gpuPassTiming: options.gpuPassTiming }),
        ...(options.ssrIdentity === undefined ? {} : { ssrIdentity: options.ssrIdentity }),
        ...(options.standardProfile === undefined
          ? {}
          : { standardProfile: options.standardProfile }),
        ...(options.rhiInstrumentation === undefined
          ? {}
          : { rhiInstrumentation: options.rhiInstrumentation }),
      },
      {
        shaderManifestUrl: options.shaderManifestUrl ?? GPU_ENGINE_MANIFEST_URL,
      },
    );
  } finally {
    globalThis.navigator.gpu.requestAdapter = originalRequestAdapter;
  }
  if (!host.ok) throw host.error;
  if (sharedDevice === undefined) throw new Error('GPU renderer fixture did not capture a device');
  const capturedDevice = sharedDevice;
  return {
    renderer: host.value.renderer,
    assets: host.value.assets,
    device: sharedDevice,
    get renderTarget() {
      return ensureRenderTarget(capturedDevice, 'rgba8unorm');
    },
    width,
    height,
    canvas,
  };
}

export async function readGpuPixels(
  device: GPUDevice,
  renderTarget: GPUTexture,
  width = GPU_FIXTURE_WIDTH,
  height = GPU_FIXTURE_HEIGHT,
): Promise<Uint8Array> {
  if (!validExtent(width) || !validExtent(height)) {
    throw new Error(`GPU readback requires positive integer extent, got ${width}x${height}`);
  }
  const bytesPerRow = rowBytes(width);
  const buffer = device.createBuffer({
    size: bytesPerRow * height,
    usage: BUFFER_USAGE_MAP_READ | BUFFER_USAGE_COPY_DST,
  });
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer(
    { texture: renderTarget },
    { buffer, bytesPerRow, rowsPerImage: height },
    { width, height, depthOrArrayLayers: 1 },
  );
  device.queue.submit([encoder.finish()]);
  await device.queue.onSubmittedWorkDone();
  await buffer.mapAsync(MAP_MODE_READ);
  const bytes = new Uint8Array(buffer.getMappedRange().slice(0));
  buffer.unmap();
  buffer.destroy();
  return bytes;
}

export function pixelOffset(x: number, y: number, width = GPU_FIXTURE_WIDTH): number {
  const bytesPerRow = rowBytes(width);
  return y * bytesPerRow + x * 4;
}

export function countRgbDifferences(left: Uint8Array, right: Uint8Array): number {
  let count = 0;
  for (let index = 0; index < Math.min(left.length, right.length); index += 4) {
    if (
      left[index] !== right[index] ||
      left[index + 1] !== right[index + 1] ||
      left[index + 2] !== right[index + 2]
    ) {
      count += 1;
    }
  }
  return count;
}

export function maxRgbDelta(left: Uint8Array, right: Uint8Array): number {
  let maximum = 0;
  for (let index = 0; index < Math.min(left.length, right.length); index += 4) {
    maximum = Math.max(
      maximum,
      Math.abs((left[index] ?? 0) - (right[index] ?? 0)),
      Math.abs((left[index + 1] ?? 0) - (right[index + 1] ?? 0)),
      Math.abs((left[index + 2] ?? 0) - (right[index + 2] ?? 0)),
    );
  }
  return maximum;
}
