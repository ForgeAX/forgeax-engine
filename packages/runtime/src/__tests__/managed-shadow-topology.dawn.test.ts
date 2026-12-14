import { buildEngineShaderTemplateManifest } from '@forgeax/engine-vite-plugin-shader';
import { it } from 'vitest';
import { rhi } from '../../../../scripts/test/webgpu-test-harness';
import { offscreenCanvas } from './hdr-evidence.fixture';
import {
  MANAGED_SHADOW_CANVAS_SIZE,
  runManagedShadowCameraRetentionCheck,
  runManagedShadowTopologyCheck,
} from './managed-shadow-topology.fixture';
import { shaderManifestUrl } from './shader-manifest-url.fixture';

const manifestUrl = shaderManifestUrl(await buildEngineShaderTemplateManifest());

it('excludes line and point primitives from native triangle shadow recording', async () => {
  const target = offscreenCanvas(MANAGED_SHADOW_CANVAS_SIZE);
  try {
    await runManagedShadowTopologyCheck(target.canvas, manifestUrl, { rhi });
  } finally {
    target.destroy();
  }
}, 60_000);

it('retains shadow pixels over 60 camera moves and redraws a newly accepted caster', async () => {
  const target = offscreenCanvas(MANAGED_SHADOW_CANVAS_SIZE);
  try {
    await runManagedShadowCameraRetentionCheck(target.canvas, manifestUrl, { rhi });
  } finally {
    target.destroy();
  }
}, 60_000);
