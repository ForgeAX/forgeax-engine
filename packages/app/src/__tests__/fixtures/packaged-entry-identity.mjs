import assert from 'node:assert/strict';
import { Camera } from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { ok } from '@forgeax/engine-types';
import { publishShaderManifest } from '@forgeax/engine-vite-plugin-shader';
import { create, globals } from 'upstream-webgpu';
import { createApp } from '../../../dist/browser.mjs';
import {
  AppError,
  FORGEAX_FRAME_SUBMITTED_EVENT,
  isAppError,
  resetBrowserFrameProgress,
} from '../../../dist/index.mjs';
import { engineWorkspaceTargetToolsPlugin } from '../../../dist/workspace-entry.mjs';

if (process.argv[2] === 'errors') {
  const result = await createApp({ isConnected: false });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'app-canvas-detached');
  assert.equal(isAppError(result.error), true);
  assert.ok(result.error instanceof AppError);
} else {
  // The real Renderer and App submit a frame on a device the kernel creates. Only native
  // input/display facts are supplied; no private frame state or publication is fabricated.
  Object.assign(globalThis, globals);
  Object.defineProperty(globalThis.navigator, 'gpu', { value: create([]), configurable: true });
  let target;
  const canvas = Object.assign(new EventTarget(), {
    isConnected: true,
    width: 64,
    height: 64,
    getContext: () => ({
      configure(options) {
        target?.destroy();
        target = options.device.createTexture({
          size: [64, 64],
          format: options.format,
          usage: options.usage,
          viewFormats: [...(options.viewFormats ?? [])],
        });
      },
      unconfigure() {},
      getCurrentTexture: () => target,
    }),
    ownerDocument: { documentElement: { dataset: {} } },
  });
  let submittedFrameId;
  canvas.addEventListener(FORGEAX_FRAME_SUBMITTED_EVENT, (event) => {
    submittedFrameId = event.detail.frameId;
  });
  const platform = {
    now: () => ok(performance.now()),
    requestFrame: () => ok(() => {}),
    display: () =>
      ok({
        width: 64,
        height: 64,
        pixelRatio: 1,
        drawingWidth: 64,
        drawingHeight: 64,
        safeArea: { x: 0, y: 0, width: 64, height: 64 },
      }),
    visible: () => true,
    subscribe: () => ok(() => {}),
    dispose() {},
  };
  const input = {
    sample: () => ({
      downKeys: new Set(),
      upKeys: new Set(),
      buttons: [false, false, false],
      movementX: 0,
      movementY: 0,
      wheelDelta: 0,
      focused: true,
    }),
    detach() {},
  };
  const manifest = `data:application/json,${encodeURIComponent(
    JSON.stringify(publishShaderManifest([], [])),
  )}`;
  const app = (
    await createApp(canvas, { platform, input }, { shaderManifestUrl: manifest })
  ).unwrap();
  try {
    app.world
      .spawn(
        { component: Camera, data: { fov: Math.PI / 3 } },
        { component: Transform, data: { pos: [0, 0, 3] } },
      )
      .unwrap();
    await app.pluginContext.plugin(engineWorkspaceTargetToolsPlugin, {
      targetId: 'target',
      display: { canvas, app },
    });
    app.start().unwrap();
    app.pause().unwrap();
    app.stepFrame(1 / 60).unwrap();
    assert.equal(submittedFrameId, 1);
    const pick = () => app.pluginContext.engineWorkspaceTargetTools.pick({ x: 32, y: 32 });
    const firstPick = pick();
    assert.equal(firstPick.targetId, 'target');
    assert.equal(firstPick.frameId, 1);
    assert.equal(firstPick.entityId, null);
    assert.equal(firstPick.granularity, 'bounds');
    assert.equal(firstPick.camera?.projection, 'perspective');
    resetBrowserFrameProgress(canvas);
    assert.throws(
      pick,
      (error) =>
        error.code === 'engine-workspace-frame-unavailable' &&
        error.detail.reason === 'missing-frame',
    );
    app.stepFrame(1 / 60).unwrap();
    assert.equal(pick().frameId, 2);
  } finally {
    (await app.dispose()).unwrap();
  }
  // Dawn's instance keeps the process alive; the checks above have all run.
  process.exit(0);
}
