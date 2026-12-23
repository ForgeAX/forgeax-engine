/// <reference types="node" />
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';

const context = new URL('../../glx/context.mjs', import.meta.url).href;
const build = new URL('../../glx/build.mjs', import.meta.url).href;

it('skips SDK loading and context selection on the ordinary simulator route', async () => {
  const { createWechatGlx } = await import(/* @vite-ignore */ context);
  const getContext = vi.fn(() => ({}));
  const factory = vi.fn();
  expect(await createWechatGlx({ wx: { env: {} } }, { getContext }, factory)).toBeUndefined();
  expect(getContext).not.toHaveBeenCalled();
  const native = { wx: { env: { isSupportEmscriptenGLX: true } } };
  expect(await createWechatGlx(native, { getContext }, factory)).toBeUndefined();
  expect(getContext).toHaveBeenCalledWith(
    'wxwebgl2',
    expect.objectContaining({ antialias: false }),
  );
  expect(factory).not.toHaveBeenCalled();
  await expect(
    createWechatGlx(native, { getContext: () => ({ emscriptenGLX: { isWebGL2: true } }) }, factory),
  ).rejects.toThrow('Incomplete');
});

it('rejects a different archive before invoking emcc', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forgeax-glx-'));
  try {
    const { buildWechatGlx } = await import(/* @vite-ignore */ build);
    await writeFile(join(root, 'libemscriptenglx_3.1.51.a'), 'invalid');
    await expect(buildWechatGlx(root, root)).rejects.toThrow('0.1.12');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Use Tencent's implementation when the opt-in SDK is present. This verifies
// WASM linking and native command encoding, not the platform GPU or pixels.
it.skipIf(!process.env.FORGEAX_WECHAT_GLX_SDK)(
  'flushes a real GLX draw batch after the host callback',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-glx-'));
    try {
      const { buildWechatGlx } = await import(/* @vite-ignore */ build);
      const { createWechatGlx } = await import(/* @vite-ignore */ context);
      const { glue } = await buildWechatGlx(process.env.FORGEAX_WECHAT_GLX_SDK, root);
      const factory = (await import(/* @vite-ignore */ pathToFileURL(glue).href)).default;
      let flush: (() => void) | undefined;
      const api = {
        ctxid: 1,
        isWebGL2: true,
        platform: 1,
        registerAfterDoFrame(callback: () => void) {
          flush = callback;
        },
        batchRender: vi.fn(() => 1),
        batchRenderAsync: vi.fn<(data: Uint32Array) => void>(),
      };
      const canvas = { getContext: () => ({ emscriptenGLX: api, getParameter: () => 16 }) };
      const native = {
        wx: { env: { isSupportEmscriptenGLX: true } },
        WXWebAssembly: {
          async instantiate(path: string, imports: WebAssembly.Imports) {
            expect(path).toBe('payload/wasm/glx.wasm.br');
            return WebAssembly.instantiate(
              new Uint8Array(await readFile(join(root, 'glx.wasm'))),
              imports,
            );
          },
        },
      };
      const bridge = await createWechatGlx(native, canvas, factory);
      const gl = bridge.surface.getContext('webgl2');
      bridge.direct.viewport(gl, 0, 0, 8, 8);
      bridge.direct.drawArrays(gl, 4, 0, 3);
      expect(flush).toBeTypeOf('function');
      flush?.();
      expect(api.batchRenderAsync.mock.calls[0]?.[0].byteLength).toBeGreaterThan(0);
      expect(bridge.batches().asynchronous).toBeGreaterThan(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);
