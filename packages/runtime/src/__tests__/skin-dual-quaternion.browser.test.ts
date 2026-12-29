// Dual-quaternion skinning on browser WebGPU and on the wgpu WebGL2 kernel,
// whose uniform palette path reads the same self-describing joint slots.

import { buildFrameModel, decodeTape } from '@forgeax/engine-rhi-debug';
import { expect, it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';
import { recordKernelDevice } from './helpers/kernel-device-recording';
import {
  drawTwist,
  TWIST_SIZE,
  TWIST_VERTICES,
  twistScene,
  verifyTwistSkinning,
} from './skin-dual-quaternion.fixture';
import { renderValue } from './standard-gbuffer-replay.fixture';

it.each([
  'webgpu',
  'wgpu-webgl2',
] as const)('draws dual-quaternion and linear twist silhouettes that match CPU skinning on %s', {
  timeout: 240_000,
}, async (backend) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = TWIST_SIZE;
  document.body.append(canvas);
  const recording = recordKernelDevice(canvas, backend);
  const host = await createKernelCompatRenderer(canvas, recording.options);
  if (!host.ok) throw host.error;
  renderValue(await host.value.initialization);
  const renderer = host.value.renderer;
  try {
    await verifyTwistSkinning(renderer);
  } finally {
    await recording.dispose();
    renderer.dispose();
    canvas.remove();
  }
});

it('renders identical single-weight animation from compact and four-slot rows on WebGL2', {
  timeout: 120_000,
}, async () => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = TWIST_SIZE;
  document.body.append(canvas);
  const recording = recordKernelDevice(canvas, 'wgpu-webgl2');
  const host = await createKernelCompatRenderer(canvas, recording.options);
  if (!host.ok) throw host.error;
  const renderer = host.value.renderer;
  try {
    renderValue(await host.value.initialization);
    for (const dual of [false, true]) {
      const draw = async (lane: 0 | 1, scale: number) => {
        const scene = twistScene(dual, { singleLane: lane });
        scene.pose(1.2, [1, scale, scale]);
        const recorder = recording.recorder;
        const pending = recorder.captureFrame();
        (await recorder.frameBoundary()).unwrap();
        const pic = await drawTwist(renderer, scene);
        (await recorder.frameBoundary()).unwrap();
        const tape = (await pending).unwrap();
        const model = buildFrameModel(decodeTape(tape.bytes).unwrap());
        const sizes = model.works.flatMap((work) => work.vertexBuffers.map((vb) => vb.size));
        expect(sizes).toContain(TWIST_VERTICES * (lane === 0 ? 52 : 80));
        expect(sizes).not.toContain(TWIST_VERTICES * (lane === 0 ? 80 : 52));
        return pic.bytes;
      };
      const rest = await draw(0, 1);
      const posed = await draw(0, 1.75);
      const reference = await draw(1, 1.75);
      expect(posed.some((v, i) => v !== rest[i])).toBe(true);
      expect(posed.length).toBe(reference.length);
      expect(posed.findIndex((v, i) => v !== reference[i])).toBe(-1);
    }
  } finally {
    await recording.dispose();
    renderer.dispose();
    canvas.remove();
  }
});
