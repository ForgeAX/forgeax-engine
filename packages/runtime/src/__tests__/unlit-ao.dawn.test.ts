import { mkdirSync, writeFileSync } from 'node:fs';
import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { attachRecorder } from '../../../../scripts/test/webgpu-test-harness';
import { constructRuntimeRendererHost } from '../internal-renderer-host-shim';
import { offscreenCanvas } from './hdr-evidence.fixture';
import { createForwardGtaoSceneDataConsumer } from './helpers/forward-gtao-scene-data';
import { UNLIT_AO_SIZE, verifyUnlitAo } from './helpers/unlit-ao';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

it('renders Unlit and PBR-Skin AO with exact rigid, masked and posed surface normals', {
  timeout: 180_000,
}, async () => {
  const target = offscreenCanvas(UNLIT_AO_SIZE);
  const surface = createForwardGtaoSceneDataConsumer(UNLIT_AO_SIZE, UNLIT_AO_SIZE);
  const recorder = attachRecorder(webgpu).unwrap();
  const created = await constructRuntimeRendererHost(
    target.canvas,
    { rhi: recorder.backend.rhi, features: [surface.feature] },
    {
      shaderManifestUrl: shaderManifestUrl(await buildEngineShaderTemplateManifest()),
    },
  );
  if (!created.ok) throw created.error;
  const host = created.value;
  try {
    await verifyUnlitAo(
      host,
      recorder,
      async (lane, tape) => {
        mkdirSync('artifacts/ao-validation', { recursive: true });
        writeFileSync(`artifacts/ao-validation/dawn-skin-${lane}.rhitape`, tape.bytes);
      },
      surface,
    );
  } finally {
    const disposed = await host.renderer.dispose();
    expect(disposed.ok).toBe(true);
    target.destroy();
  }
});
