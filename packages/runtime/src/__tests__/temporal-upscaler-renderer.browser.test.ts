import { it } from 'vitest';
import { commands } from 'vitest/browser';
import { verifyTemporalUpscalerRenderer } from './temporal-upscaler-renderer.fixture';

it.each([
  'forward',
  'deferred',
] as const)('renders sixty %s TemporalUpscaler frames on a Browser canvas with the same replay and lifecycle oracle as Dawn', {
  timeout: 240_000,
}, async (renderPath) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  document.body.append(canvas);
  try {
    await verifyTemporalUpscalerRenderer(
      canvas,
      undefined,
      async (filename, bytes) => {
        if (filename !== 'shared-exposure-bloom-failure.rhitape' || typeof bytes === 'string')
          return;
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += 8192) {
          binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
        }
        await commands.writeFile(
          `artifacts/ci-focus/temporal-upscaler-renderer/${renderPath}/${filename}`,
          btoa(binary),
          'base64',
        );
      },
      renderPath,
    );
  } finally {
    canvas.remove();
  }
});
