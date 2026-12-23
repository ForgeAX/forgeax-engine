import { World } from '@forgeax/engine-ecs';
import { ensureKernelModuleReady } from '@forgeax/engine-render-kernel';
import { expect, it, vi } from 'vitest';
import * as linked from '../../../render-wasm/pkg/wechat/render_wasm.js';
import { createBlitzUi } from '../../../ui-blitz/src/index.js';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { readUiFrame } from './cpu-ui.fixture';
import { createDisplayP3Scene, pixelAt } from './display-p3.fixture';

it('rasterizes and retains the linked WeChat Blitz document on the WebGL2 kernel surface', {
  timeout: 120_000,
}, async () => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  document.body.append(canvas);
  await ensureKernelModuleReady({
    initFn: async () => {
      const url = new URL('../../../render-wasm/pkg/wechat/render_wasm_bg.wasm', import.meta.url);
      await linked.default({ module_or_path: url });
      return linked;
    },
  });
  expect('paint_gpu' in linked.UiDocument.prototype).toBe(false);
  const ui = await createBlitzUi({
    native: linked.UiDocument,
    width: 64,
    height: 64,
    html: '<!doctype html><style>body{margin:0}div{background:#ff4020;position:absolute;left:8px;top:4px;width:32px;height:16px}</style><div></div>',
    onError(error) {
      throw error;
    },
  });
  const world = new World();
  let paints = 0;
  let loseDevice: (() => void) | undefined;
  const errors: unknown[] = [];
  try {
    const host = (
      await createKernelCompatRenderer(canvas, {
        renderBackend: 'webgl2',
        deviceFaults: {
          deviceLost: () =>
            new Promise<{ reason: 'unknown'; message: string }>((resolve) => {
              loseDevice = () => resolve({ reason: 'unknown', message: 'WebGL2 host replacement' });
            }),
        },
        ui: {
          kind: 'native',
          paint(time, kernel, texture, revision) {
            if (!ui.paintIntoKernel(time, kernel, texture, revision)) return null;
            paints++;
            return 'texture';
          },
        },
      })
    ).unwrap();
    try {
      (await host.initialization).unwrap();
      const draw = async () => (await readUiFrame(host.renderer, world)).rgba;
      const first = await draw();
      expect(pixelAt(first, [16, 12])).toEqual([255, 64, 32]);
      expect(pixelAt(first, [16, 52])).not.toEqual([255, 64, 32]);
      expect(await draw()).toEqual(first);
      expect(paints).toBe(1);
      if (!loseDevice) throw new Error('Missing device loss hook');
      loseDevice();
      await vi.waitFor(() => expect(host.renderer.state()).toBe('device-lost'));
      (await host.renderer.recover()).unwrap();
      expect(await draw()).toEqual(first);
      expect(paints).toBe(2);
      const div = ui.document.querySelector<HTMLElement>('div');
      if (!div) throw new Error('Missing test element');
      div.style.background = 'blue';
      expect(pixelAt(await draw(), [16, 12])).toEqual([0, 0, 255]);
      const scene = createDisplayP3Scene(host.renderer, errors);
      try {
        const pixels = async () => (await scene.readFinal()).rgba;
        div.style.display = 'none';
        const background = await pixels();
        div.style.display = 'block';
        div.style.opacity = '0.5';
        const translucent = await pixels();
        const before = pixelAt(background, [16, 12]);
        const blended = pixelAt(translucent, [16, 12]);
        expect(Math.abs(blended[2] - (before[2] + 255) / 2)).toBeLessThanOrEqual(1);
        expect(Math.abs(blended[0] - before[0] / 2)).toBeLessThanOrEqual(1);
        expect(pixelAt(translucent, [16, 52])).toEqual(pixelAt(background, [16, 52]));
        div.style.opacity = '1';
        div.style.filter = 'grayscale(1)';
        const gray = pixelAt(await pixels(), [16, 12]);
        expect(gray[0]).toBeGreaterThan(0);
        expect(gray[0]).toBe(gray[1]);
        expect(gray[0]).toBe(gray[2]);
        div.style.display = 'none';
        expect(await pixels()).toEqual(background);
        expect(errors).toEqual([]);
      } finally {
        scene.dispose();
      }
    } finally {
      await host.renderer.dispose();
    }
  } finally {
    ui.dispose();
    canvas.remove();
  }
});
