import { DEFAULT_STANDARD_PROFILE } from '@forgeax/engine-render';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { expect, it } from 'vitest';
import { commands } from 'vitest/browser';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { DISPLAY_P3_SIZE } from './display-p3.fixture';
import {
  afterTonemapFixture,
  postEffectFixture,
  verifyAfterTonemapOutput,
  verifyEncodedPostEffects,
} from './encoded-post-effects.fixture';
import { recordKernelDevice } from './helpers/kernel-device-recording';
import { renderValue } from './standard-gbuffer-replay.fixture';

it.each([
  { name: 'webgpu', webgl2: false },
  { name: 'webgl2', webgl2: true },
] as const)('chains three encoded effects in the browser on $name', {
  timeout: 180_000,
}, async ({ name, webgl2 }) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = DISPLAY_P3_SIZE;
  document.body.append(canvas);
  const recording = recordKernelDevice(canvas, webgl2 ? 'wgpu-webgl2' : 'webgpu');
  const { features, state } = postEffectFixture();
  const afterTonemap = afterTonemapFixture();
  try {
    const { renderer, initialization } = renderValue(
      await createKernelCompatRenderer(canvas, {
        renderPlugins: [standard3dBrowserPlugin()],
        ...recording.options,
        features: [...features, ...afterTonemap.features],
        standardProfile: { ...DEFAULT_STANDARD_PROFILE },
      }),
    );
    try {
      renderValue(await initialization);
      expect(renderer.inspect().capabilities.compute).toBe(!webgl2);
      const save = async (filename: string, bytes: Uint8Array) => {
        let binary = '';
        for (let start = 0; start < bytes.length; start += 8192)
          binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
        await commands.writeFile(
          `artifacts/encoded-post-effects/browser-${name}/${filename}`,
          btoa(binary),
          'base64',
        );
      };
      await verifyEncodedPostEffects(renderer, recording.recorder, state, save);
      await verifyAfterTonemapOutput(
        renderer,
        recording.recorder,
        afterTonemap.state,
        save,
        webgl2,
      );
    } finally {
      renderValue(await renderer.dispose());
    }
  } finally {
    await recording.dispose();
    canvas.remove();
  }
});
