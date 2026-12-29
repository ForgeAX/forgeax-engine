import { encodePng } from '@forgeax/engine-image/png';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { prepareShaderProgramCompiler } from '@forgeax/engine-shader-compiler/program';
import { expect, it } from 'vitest';
import { commands, page } from 'vitest/browser';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { recordKernelDevice } from './helpers/kernel-device-recording';
import { verifyChannelShadows } from './lighting-channels-shadow.fixture';

it('applies object receive toggles to real WebGL2 directional and spot shadows', async () => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  document.body.append(canvas);
  const recording = recordKernelDevice(canvas, 'wgpu-webgl2');
  let host: Awaited<ReturnType<typeof createKernelCompatRenderer>> | undefined;
  try {
    host = await createKernelCompatRenderer(canvas, {
      ...recording.options,
      renderPlugins: [standard3dBrowserPlugin()],
      bundler: { shaderManifestUrl: '/shaders/manifest.json', prepareShaderProgramCompiler },
    });
    if (!host.ok) throw new Error(JSON.stringify(host.error));
    const initialized = await host.value.initialization;
    if (!initialized.ok) throw initialized.error;
    expect(host.value.renderer.inspect().capabilities.backendKind).toBe('wgpu-webgl2');
    const save = async (name: string, bytes: Uint8Array) => {
      let binary = '';
      for (let i = 0; i < bytes.length; i += 8192)
        binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      await commands.writeFile(`artifacts/webgl2-basics/shadow/${name}`, btoa(binary), 'base64');
    };
    await verifyChannelShadows(
      host.value.renderer,
      recording.recorder,
      async (name, tape, image, facts) => {
        await save(`${name}.rhitape`, tape.bytes);
        await save(`${name}.json`, new TextEncoder().encode(JSON.stringify(facts)));
        await save(`${name}-linear-luminance.f32`, new Uint8Array(image.buffer));
        const rgba = new Uint8Array(256 * 256 * 4);
        for (let y = 0; y < 256; y++)
          for (let x = 0; x < 256; x++) {
            const luminance = image[Math.floor(y / 4) * 64 + Math.floor(x / 4)] ?? 0;
            const value = Math.round(Math.max(0, Math.min(1, luminance * 4)) * 255);
            rgba.set([value, value, value, 255], (y * 256 + x) * 4);
          }
        await save(`${name}-linear.png`, encodePng(256, 256, rgba));
        const screenshot = await page.elementLocator(canvas).screenshot({ base64: true });
        await commands.writeFile(
          `artifacts/webgl2-basics/shadow/${name}.png`,
          typeof screenshot === 'string' ? screenshot : screenshot.base64,
          'base64',
        );
      },
      { paths: ['forward'], kinds: ['directional', 'spot'], warmFrames: 60 },
    );
  } finally {
    if (host?.ok) await host.value.renderer.dispose();
    await recording.dispose();
    canvas.remove();
  }
}, 120_000);
