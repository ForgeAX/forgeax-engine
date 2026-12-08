import { WebGPURenderer } from '@forgeax/engine/three';
import { it } from 'vitest';
import { saveBrowserEvidence } from './browser-evidence.fixture';
import { verifyTargetMips } from './target-mips.fixture';

it('verifyTargetMips on browser', { timeout: 120000 }, async () => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const renderer = new WebGPURenderer({ canvas });
  try {
    await verifyTargetMips(renderer, async (name, frame) => {
      await saveBrowserEvidence(`r187-${name}`, frame);
    });
  } finally {
    await renderer.dispose();
  }
});
