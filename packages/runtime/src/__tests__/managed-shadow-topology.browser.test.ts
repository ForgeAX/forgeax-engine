import { it } from 'vitest';
import {
  MANAGED_SHADOW_CANVAS_SIZE,
  runManagedShadowCameraRetentionCheck,
  runManagedShadowTopologyCheck,
} from './managed-shadow-topology.fixture';

function createBrowserCanvas(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = MANAGED_SHADOW_CANVAS_SIZE;
  canvas.height = MANAGED_SHADOW_CANVAS_SIZE;
  document.body.append(canvas);
  return canvas;
}

it('excludes line and point primitives from native triangle shadow recording', async () => {
  const canvas = createBrowserCanvas();
  try {
    await runManagedShadowTopologyCheck(canvas, '/shaders/manifest.json');
  } finally {
    canvas.remove();
  }
}, 60_000);

it('retains shadow pixels over 60 camera moves and redraws a newly accepted caster', async () => {
  const canvas = createBrowserCanvas();
  try {
    await runManagedShadowCameraRetentionCheck(canvas, '/shaders/manifest.json');
  } finally {
    canvas.remove();
  }
}, 60_000);
