import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { kernelDeviceRecorder } from '@forgeax/engine-rhi-debug';
import { it } from 'vitest';
import { commands, page } from 'vitest/browser';

import { createKernelCompatRenderer } from '../../createKernelCompatRenderer';
import {
  measureDeformedFrames,
  renderValue,
  SKIN_PICK_SIZE,
  verifySkinnedPicking,
} from './skinned-triangle-gpu.fixture';

it.each([
  'morph',
  'skin-morph',
  'morph-instances',
] as const)('matches live Browser WebGPU %s pixels to exact picks and fresh RHI replay', {
  timeout: 240_000,
}, async (deformation) => {
  const measurePerformance =
    deformation === 'skin-morph' &&
    (import.meta as ImportMeta & { env: Record<string, string | undefined> }).env
      .VITE_PICKING_PERF === '1';
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SKIN_PICK_SIZE;
  canvas.style.width = canvas.style.height = '512px';
  const surface = document.createElement('div');
  surface.style.cssText = 'position:relative;width:512px;height:512px;';
  surface.append(canvas);
  document.body.append(surface);
  const recording = kernelDeviceRecorder(canvas.getContext('webgpu') ?? undefined);
  const host = renderValue(
    await createKernelCompatRenderer(canvas, {
      gpuDeviceObserver: recording.observer,
      surfaceAlphaMode: 'premultiplied',
      width: SKIN_PICK_SIZE,
      height: SKIN_PICK_SIZE,
      renderPlugins: [standard3dBrowserPlugin()],
      // Functional pixel/picking/replay checks do not consume GPU timestamps.
      ...(measurePerformance ? { gpuPassTiming: {} } : {}),
    }),
  );
  const directory = `artifacts/morph-triangle-picking/browser/${deformation}`;
  const save = async (name: string, bytes: Uint8Array) => {
    for (let offset = 0; offset < bytes.length; offset += 1024 * 1024) {
      let binary = '';
      const chunk = bytes.subarray(offset, offset + 1024 * 1024);
      for (let i = 0; i < chunk.length; i += 8192)
        binary += String.fromCharCode(...chunk.subarray(i, i + 8192));
      await commands.writeFile(`${directory}/${name}`, btoa(binary), {
        encoding: 'base64',
        flag: offset === 0 ? 'w' : 'a',
      });
    }
  };
  try {
    await verifySkinnedPicking(
      host.renderer,
      recording.recorder,
      save,
      async (name, pixels) => {
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:absolute;inset:0;pointer-events:none;';
        const label = document.createElement('div');
        label.textContent = `${name} · ${pixels.length} exact triangle hits`;
        label.style.cssText =
          'position:absolute;top:12px;left:12px;color:white;background:#16202bcc;padding:6px;font:14px sans-serif;';
        overlay.append(label);
        for (const [x, y] of pixels) {
          const marker = document.createElement('span');
          marker.style.cssText = `position:absolute;left:${(x + 0.5) * 4}px;top:${(y + 0.5) * 4}px;width:5px;height:5px;transform:translate(-50%,-50%);border:1px solid white;border-radius:50%;background:#00cfa8;`;
          overlay.append(marker);
        }
        surface.append(overlay);
        await page
          .elementLocator(surface)
          .screenshot({ path: `../../../../../${directory}/${name}.png`, save: true });
        overlay.remove();
      },
      deformation,
      (import.meta as ImportMeta & { env: Record<string, string | undefined> }).env
        .FORGEAX_BROWSER_CI_LIGHTWEIGHT === '1',
    );
    if (measurePerformance) await measureDeformedFrames(host.renderer, save);
  } finally {
    await host.renderer.dispose();
    await recording.dispose();
    surface.remove();
  }
});
