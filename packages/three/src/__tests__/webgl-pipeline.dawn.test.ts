import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { it } from 'vitest';
import { offscreenCanvas } from '../../../runtime/src/__tests__/hdr-evidence.fixture';
import { shaderManifestUrl } from '../../../runtime/src/__tests__/shader-manifest-url.fixture';
import {
  verifyWebGLAmbientOcclusion,
  verifyWebGLComposerModes,
  verifyWebGLEnvironmentBake,
  verifyWebGLEnvironmentFromScene,
  verifyWebGLMeshKinds,
  verifyWebGLMultisampledTarget,
  verifyWebGLUnwrittenTarget,
  verifyWebGLViewports,
} from './webgl-pipeline.fixture';

async function surface() {
  const offscreen = offscreenCanvas(64);
  return {
    shared: {
      canvas: offscreen.canvas as unknown as OffscreenCanvas,
      forgeax: {
        headless: true,
        // The host takes each display frame, so the renderer keeps one to read back.
        presentCanvas: () => {},
        bundler: {
          shaderManifestUrl: shaderManifestUrl(await buildEngineShaderTemplateManifest()),
        },
      },
    },
    destroy: offscreen.destroy,
  };
}

it('verifyWebGLMultisampledTarget on dawn', { timeout: 120000 }, async () => {
  const s = await surface();
  try {
    await verifyWebGLMultisampledTarget(s.shared);
  } finally {
    s.destroy();
  }
});

it('verifyWebGLEnvironmentBake on dawn', { timeout: 120000 }, async () => {
  const s = await surface();
  try {
    await verifyWebGLEnvironmentBake(s.shared);
  } finally {
    s.destroy();
  }
});

it('verifyWebGLAmbientOcclusion on dawn', { timeout: 120000 }, async () => {
  const s = await surface();
  try {
    await verifyWebGLAmbientOcclusion(s.shared);
  } finally {
    s.destroy();
  }
});

it('verifyWebGLUnwrittenTarget on dawn', { timeout: 120000 }, async () => {
  const s = await surface();
  try {
    await verifyWebGLUnwrittenTarget(s.shared);
  } finally {
    s.destroy();
  }
});

it('verifyWebGLMeshKinds on dawn', { timeout: 120000 }, async () => {
  const s = await surface();
  try {
    await verifyWebGLMeshKinds(s.shared);
  } finally {
    s.destroy();
  }
});

it('verifyWebGLEnvironmentFromScene on dawn', { timeout: 120000 }, async () => {
  const s = await surface();
  try {
    await verifyWebGLEnvironmentFromScene(s.shared);
  } finally {
    s.destroy();
  }
});

it('verifyWebGLComposerModes on dawn', { timeout: 120000 }, async () => {
  const s = await surface();
  try {
    await verifyWebGLComposerModes(s.shared);
  } finally {
    s.destroy();
  }
});

it('verifyWebGLViewports on dawn', { timeout: 120000 }, async () => {
  const s = await surface();
  try {
    await verifyWebGLViewports(s.shared);
  } finally {
    s.destroy();
  }
});
