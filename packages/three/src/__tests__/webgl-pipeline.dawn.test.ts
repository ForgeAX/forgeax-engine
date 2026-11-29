import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { it } from 'vitest';
import { offscreenCanvas } from '../../../runtime/src/__tests__/hdr-evidence.fixture';
import { shaderManifestUrl } from '../../../runtime/src/__tests__/shader-manifest-url.fixture';
import {
  verifyWebGLAmbientOcclusion,
  verifyWebGLComposerModes,
  verifyWebGLCustomPass,
  verifyWebGLDepthTexture,
  verifyWebGLEnvironmentBake,
  verifyWebGLEnvironmentFromScene,
  verifyWebGLProgramKinds,
  verifyWebGLProgramMeshKinds,
  verifyWebGLSpotLightMap,
  verifyWebGLUnwrittenTarget,
  verifyWebGLViewports,
} from './webgl-pipeline.fixture';

async function surface() {
  const offscreen = offscreenCanvas(64);
  return {
    shared: {
      canvas: offscreen.canvas as unknown as OffscreenCanvas,
      forgeax: {
        bundler: {
          shaderManifestUrl: shaderManifestUrl(await buildEngineShaderTemplateManifest()),
        },
      },
    },
    destroy: offscreen.destroy,
  };
}

it('verifyWebGLCustomPass on dawn', { timeout: 120000 }, async () => {
  const s = await surface();
  try {
    await verifyWebGLCustomPass(s.shared);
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

it('verifyWebGLDepthTexture on dawn', { timeout: 120000 }, async () => {
  const s = await surface();
  try {
    await verifyWebGLDepthTexture(s.shared);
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

it('verifyWebGLProgramKinds on dawn', { timeout: 120000 }, async () => {
  const s = await surface();
  try {
    await verifyWebGLProgramKinds(s.shared);
  } finally {
    s.destroy();
  }
});

it('verifyWebGLProgramMeshKinds on dawn', { timeout: 120000 }, async () => {
  const s = await surface();
  try {
    await verifyWebGLProgramMeshKinds(s.shared);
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

it('verifyWebGLSpotLightMap on dawn', { timeout: 120000 }, async () => {
  const s = await surface();
  try {
    await verifyWebGLSpotLightMap(s.shared);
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

it('verifyWebGLDepthTexture of a multisampled target on dawn', { timeout: 120000 }, async () => {
  const s = await surface();
  try {
    await verifyWebGLDepthTexture(s.shared, 4);
  } finally {
    s.destroy();
  }
});

it('verifyWebGLDepthTexture of a multisampled target through WebGPURenderer on dawn', {
  timeout: 120000,
}, async () => {
  const s = await surface();
  try {
    await verifyWebGLDepthTexture(s.shared, 4, true);
  } finally {
    s.destroy();
  }
});
