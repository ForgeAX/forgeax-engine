import { encodePng } from '@forgeax/engine-image/png';
import { createKernelCompatRenderer } from '@forgeax/engine-runtime';
import { drawReadyFrame } from '../../../../scripts/test/ready-render-frame.mjs';

export async function createDawnCaptureContext(width = 640, height = 360) {
  let create;
  let globals;
  try {
    ({ create, globals } = await import('upstream-webgpu'));
  } catch (err) {
    console.warn(
      `[dawn-capture] upstream-webgpu unavailable (${err instanceof Error ? err.message : String(err)}); running headless without GPU screenshots`,
    );
    return null;
  }

  Object.assign(globalThis, globals);
  if (!('navigator' in globalThis) || globalThis.navigator === undefined) {
    Object.defineProperty(globalThis, 'navigator', {
      value: {},
      configurable: true,
      writable: true,
    });
  }

  const gpu = create([]);
  Object.defineProperty(globalThis.navigator, 'gpu', {
    value: gpu,
    configurable: true,
    writable: true,
  });
  gpu.getPreferredCanvasFormat = () => 'rgba8unorm';

  const origRequestAdapter = gpu.requestAdapter.bind(gpu);
  const bytesPerRow = Math.ceil((width * 4) / 256) * 256;

  async function createCaseRenderScope() {
    let activeDevice = null;
    let renderTarget = null;

    gpu.requestAdapter = async (opts) => {
      const adapter = await origRequestAdapter(opts);
      if (!adapter) return adapter;
      const origRequestDevice = adapter.requestDevice.bind(adapter);
      adapter.requestDevice = async (desc) => {
        const dev = await origRequestDevice(desc);
        activeDevice = dev;
        return dev;
      };
      return adapter;
    };

    const ensureTarget = (device, format = 'rgba8unorm') => {
      if (renderTarget) return renderTarget;
      renderTarget = device.createTexture({
        size: { width, height, depthOrArrayLayers: 1 },
        format,
        usage: 0x10 | 0x01,
        viewFormats: ['rgba8unorm-srgb'],
      });
      return renderTarget;
    };

    const mockCanvas = {
      width,
      height,
      getContext(kind) {
        if (kind !== 'webgpu') return null;
        return {
          configure(desc) {
            ensureTarget(desc.device, desc.format ?? 'rgba8unorm');
          },
          unconfigure() {},
          getCurrentTexture() {
            return ensureTarget(activeDevice, 'rgba8unorm');
          },
        };
      },
      addEventListener() {},
      removeEventListener() {},
    };

    const hostRes = await createKernelCompatRenderer(mockCanvas);
    gpu.requestAdapter = origRequestAdapter;
    if (!hostRes.ok) {
      throw new Error(`createKernelCompatRenderer failed: ${String(hostRes.error.message)}`);
    }
    const { renderer, assets } = hostRes.value;

    async function captureWorldPng(world) {
      const attached = renderer.attach(world);
      if (!attached.ok) {
        throw new Error(`renderer.attach failed: ${String(attached.error.code)}`);
      }
      const lease = attached.value;
      await drawReadyFrame(renderer, { source: lease });
      await drawReadyFrame(renderer, { source: lease });

      await activeDevice.queue.onSubmittedWorkDone();
      const readBuf = activeDevice.createBuffer({
        size: bytesPerRow * height,
        usage: 0x01 | 0x08,
      });
      const encoder = activeDevice.createCommandEncoder();
      encoder.copyTextureToBuffer(
        { texture: renderTarget },
        { buffer: readBuf, bytesPerRow, rowsPerImage: height },
        { width, height, depthOrArrayLayers: 1 },
      );
      activeDevice.queue.submit([encoder.finish()]);
      await readBuf.mapAsync(0x01);
      const mapped = new Uint8Array(readBuf.getMappedRange().slice(0));
      readBuf.unmap();
      readBuf.destroy();

      const rgba = new Uint8Array(width * height * 4);
      for (let y = 0; y < height; y++) {
        rgba.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
      }
      let nonZeroRgb = 0;
      for (let i = 0; i < rgba.length; i += 4) {
        if ((rgba[i] ?? 0) + (rgba[i + 1] ?? 0) + (rgba[i + 2] ?? 0) > 24) {
          nonZeroRgb += 1;
        }
      }
      lease.dispose?.();
      return {
        pngBytes: encodePng(width, height, rgba),
        litPixelRatio: nonZeroRgb / (width * height),
      };
    }

    function dispose() {
      renderer.dispose?.();
      renderTarget?.destroy?.();
    }

    return { assets, captureWorldPng, dispose };
  }

  return {
    width,
    height,
    createCaseRenderScope,
  };
}
