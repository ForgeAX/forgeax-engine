import { Camera, perspective } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { attachBrowserGpuDeviceRecorder } from '../host-adapter';
import { createToolPreviewHost } from '../tool-preview/bootstrap';
import { createToolPreviewRecipe } from '../tool-preview/recipe';

it('captures a preview frame from the kernel-owned device and replays it on a fresh device', {
  timeout: 120_000,
}, async () => {
  const created = await createToolPreviewHost({
    recipe: createToolPreviewRecipe({ viewport: { width: 64, height: 64 }, frames: 3 }),
    snapshot: { revision: 1, digest: `sha256:${'0'.repeat(64)}` },
    bundler: {
      shaderManifestUrl: '/shaders/manifest.json',
      attachGpuDeviceRecorder: attachBrowserGpuDeviceRecorder,
    },
    prepare(app) {
      app.world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 4] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 20 }),
              clearColor: [0.25, 0.5, 0.75, 1],
            },
          },
        )
        .unwrap();
    },
  });
  expect(created.ok, created.ok ? undefined : JSON.stringify(created.error)).toBe(true);
  if (!created.ok) return;
  try {
    // The preview hands the App no RHI: the kernel owns the device the tape was recorded on.
    expect(created.value.app.renderer.inspect().capabilities.backendKind).toBe('webgpu');
    const run = await created.value.run();
    expect(run.ok, run.ok ? undefined : JSON.stringify(run.error)).toBe(true);
    if (!run.ok) return;
    expect(run.value.tape.byteLength).toBeGreaterThan(0);
    // The replayed frame is the cleared canvas, so every pixel is lit.
    expect(run.value.nonBlackPixels).toBe(64 * 64);
  } finally {
    (await created.value.dispose()).unwrap();
  }
});
