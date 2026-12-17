import type { NativeWgpuInitializer } from '@forgeax/engine-render-wasm/native-host';
import { type BrowserCommands, commands as browserCommands } from 'vitest/browser';
import { TEXTURE_FORMAT_RGBA8_UNORM } from '../dynamic-texture.js';
import { type WasmWgpuKernelModule, WasmWgpuRenderKernel } from '../wasm-wgpu-kernel.js';

const commands = browserCommands as BrowserCommands & {
  prepareNativeWgpuModule(): Promise<string>;
};

export const TOP = [220, 30, 60, 255];
export const BOTTOM = [20, 200, 90, 255];

/** A WebGL2 kernel created from the producer-derived native binding, with a canvas to copy. */
export async function nativeImageFixture(sourceKind: 'html' | 'offscreen') {
  const code = await commands.prepareNativeWgpuModule();
  const moduleUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  const native: WasmWgpuKernelModule & NativeWgpuInitializer = await import(
    /* @vite-ignore */ moduleUrl
  );
  URL.revokeObjectURL(moduleUrl);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 4;
  const source =
    sourceKind === 'html' ? document.createElement('canvas') : new OffscreenCanvas(4, 4);
  source.width = source.height = 4;
  const source2d = source.getContext('2d') as
    | CanvasRenderingContext2D
    | OffscreenCanvasRenderingContext2D
    | null;
  if (source2d === null) throw new Error('Actual 2D canvas is required');
  source2d.fillStyle = `rgb(${TOP.slice(0, 3).join(',')})`;
  source2d.fillRect(0, 0, 4, 2);
  source2d.fillStyle = `rgb(${BOTTOM.slice(0, 3).join(',')})`;
  source2d.fillRect(0, 2, 4, 2);

  const bytes = new Uint8Array(
    await (
      await fetch(new URL('../../../render-wasm/pkg/render_wasm_bg.wasm', import.meta.url))
    ).arrayBuffer(),
  );
  await native.initializeNativeWgpu({
    surfaces: [canvas],
    readWasm: async () => bytes,
    instantiate: (imports) => WebAssembly.instantiate(bytes, imports as WebAssembly.Imports),
  });
  const kernel = await WasmWgpuRenderKernel.createForCanvas(native, canvas, 'webgl2');
  const deviceErrors: string[] = [];
  kernel.onDeviceError((message) => deviceErrors.push(message));
  const color = kernel.assets
    .createTexture({
      width: 4,
      height: 4,
      format: TEXTURE_FORMAT_RGBA8_UNORM,
      usage: 0x01 | 0x02 | 0x04 | 0x10,
    })
    .unwrap();
  const gl = canvas.getContext('webgl2');
  if (!gl) throw new Error('Actual WebGL2 is required');
  let ticket = 0;
  return {
    gl,
    deviceErrors,
    copy() {
      const copyImage = kernel.assets.copyExternalImageToTexture;
      if (copyImage === undefined) throw new Error('the kernel has no image copy');
      return copyImage(color, source, 4, 4);
    },
    async read() {
      ticket += 1;
      const rec = kernel.beginFrame(ticket, 4, 4).unwrap();
      rec.requestReadback(color, ticket);
      kernel.submitFrame(rec).unwrap();
      const pixels = (await kernel.readbackTicket(ticket)).unwrap().pixels;
      return {
        top: [...pixels.slice(0, 4)],
        bottom: [...pixels.slice(3 * 16, 3 * 16 + 4)],
      };
    },
    dispose() {
      kernel.dispose();
      canvas.remove();
    },
  };
}
