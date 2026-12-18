import { mkdirSync, writeFileSync } from 'node:fs';
import { it } from 'vitest';
import * as webgpu from '../../../../scripts/test/webgpu-test-harness';
import { attachRecorder } from '../../../../scripts/test/webgpu-test-harness';
import { verifyNormalBump } from './normal-bump.fixture';
import { createGpuRendererFixture } from './post-process-gpu-fixture';

it('validates normal/bump pixels, material bytes and fresh RHI replay in Dawn', {
  timeout: 240_000,
}, async () => {
  const recorder = attachRecorder(webgpu).unwrap();
  const fixture = await createGpuRendererFixture({
    width: 64,
    height: 64,
    rhi: recorder.backend.rhi,
  });
  try {
    mkdirSync('artifacts/normal-bump/dawn', { recursive: true });
    await verifyNormalBump(fixture.renderer, recorder, (name, bytes) => {
      writeFileSync(`artifacts/normal-bump/dawn/${name}`, bytes);
    });
  } finally {
    await fixture.renderer.dispose();
    fixture.renderTarget.destroy();
    (await recorder.dispose()).unwrap();
  }
});
