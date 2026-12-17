import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { expect, it } from 'vitest';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { attachRecorder } from '../../../../scripts/test/webgpu-test-harness';
import { verifyPostProcessDepth } from './post-process-depth.gpu-fixture';

it.each([
  'forward',
  'deferred',
] as const)('projects displaced %s output-domain coverage on both geometry lanes', async (renderPath) => {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(await buildEngineShaderTemplateManifest())]),
  );
  const recorder = attachRecorder(webgpu).unwrap();
  try {
    expect(await verifyPostProcessDepth(url, { recorder, renderPath })).toHaveLength(2);
  } finally {
    URL.revokeObjectURL(url);
    (await recorder.dispose()).unwrap();
  }
}, 120_000);
