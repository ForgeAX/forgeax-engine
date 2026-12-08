import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';

import {
  assembleNativeSponzaRendererHost,
  captureNativeSurfaceAfterFrame,
  evaluateNativeSurfacePresentation,
  inspectNativeSponzaGi,
} from '../native-sponza-renderer.mjs';

test('native GI inspection maps active Lumen HWRT diagnostics cleanly', () => {
  const active = inspectNativeSponzaGi({
    requestedMode: 'lumen-hwrt',
    effectiveMode: 'lumen-hwrt',
    gather: 'screen-probe',
    fallbackReason: null,
    active: true,
    activePasses: ['lumen.hwrt.trace', 'lumen.hwrt.spatial', 'lumen.hwrt.composite'],
  });
  assert.equal(active.state, 'ready');
  assert.equal(active.traversal, 'ray-query');
  assert.equal(active.traversalFallback, null);
  assert.equal(active.active, true);
  assert.equal(active.gather, 'screen-probe');
  assert.equal(active.failed, false);
});

test('native GI inspection maps honest no-HWRT fallback, failure, and off states', () => {
  const fallback = inspectNativeSponzaGi({
    requestedMode: 'lumen-hwrt',
    effectiveMode: 'off',
    gather: 'irradiance-field',
    fallbackReason: 'backend-has-no-ray-query',
    active: false,
    activePasses: [],
  });
  assert.equal(fallback.state, 'off');
  assert.equal(fallback.traversal, 'off');
  assert.equal(fallback.traversalFallback, 'backend-has-no-ray-query');
  assert.equal(fallback.failed, false);

  const failed = inspectNativeSponzaGi({
    requestedMode: 'lumen-hwrt',
    effectiveMode: 'off',
    gather: 'screen-probe',
    fallbackReason: 'feature-init-failed',
    active: false,
    activePasses: [],
    error: 'shader compile failed',
  });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.failed, true);

  assert.deepEqual(inspectNativeSponzaGi(undefined), {
    state: 'off',
    requestedMode: 'off',
    effectiveMode: 'off',
    gather: null,
    active: false,
    activePasses: [],
    failed: false,
    traversal: 'off',
    traversalFallback: 'disabled-by-config',
  });
});

test('native Sponza builds its World from the Runtime assembly asset owner', () => {
  const subscribed = [];
  const renderer = {
    subscribe(listener) {
      subscribed.push(listener);
      return () => {};
    },
  };
  const assets = new AssetRegistry();
  const errors = [];
  const host = assembleNativeSponzaRendererHost(
    { ok: true, value: { renderer, assets } },
    errors,
  );

  assert.ok(host.world instanceof World);
  assert.equal(host.renderer, renderer);
  assert.equal(host.assets, assets);
  assert.equal(host.world.assets, assets);
  assert.equal(subscribed.length, 1);

  const failure = new Error('renderer event');
  subscribed[0]({ kind: 'error', error: failure });
  assert.deepEqual(errors, [failure]);
  assets.dispose();
});

test('native Sponza reports a structured Runtime construction failure', () => {
  const failure = { code: 'renderer-host-failed', detail: { owner: 'runtime' } };
  assert.throws(
    () => assembleNativeSponzaRendererHost({ ok: false, error: failure }),
    /native Renderer bootstrap failed:.*renderer-host-failed/,
  );
});

test('native Surface may configure after the first completed blocked frame', () => {
  let configuration = null;
  const context = {
    getConfiguration: () => configuration,
    supportedTextureUsages: 0x10,
    supportedAlphaModes: ['opaque'],
  };
  const request = { info: { vendor: 'nvidia', device: 'RTX 4080', architecture: 'Ada' } };

  assert.equal(captureNativeSurfaceAfterFrame(context, request, 1), undefined);
  assert.deepEqual(evaluateNativeSurfacePresentation('blocked', false), { ready: false, invalid: false });
  assert.deepEqual(evaluateNativeSurfacePresentation('blocked', true), { ready: false, invalid: false });
  assert.deepEqual(evaluateNativeSurfacePresentation('ready', false), { ready: false, invalid: true });

  const adapterInfo = { vendor: 'nvidia', device: 'RTX 4080', architecture: 'Ada' };
  configuration = {
    device: { adapterInfo, features: new Set(['timestamp-query']) },
    format: 'bgra8unorm',
    alphaMode: 'opaque',
    colorSpace: 'srgb',
  };
  assert.deepEqual(captureNativeSurfaceAfterFrame(context, request, 3, {
    width: 1600,
    height: 900,
    scaleFactor: 2,
    visible: true,
  }), {
    configuredFrameId: 3,
    rendererDevice: { info: adapterInfo, features: ['timestamp-query'] },
    surface: {
      format: 'bgra8unorm',
      usage: undefined,
      viewFormats: [],
      alphaMode: 'opaque',
      colorSpace: 'srgb',
      extent: { width: 1600, height: 900, scaleFactor: 2 },
      supportedTextureUsages: 0x10,
      supportedAlphaModes: ['opaque'],
    },
  });
  assert.deepEqual(evaluateNativeSurfacePresentation('ready', true), { ready: true, invalid: false });
});

test('native Surface configuration must identify the Renderer adapter', () => {
  const context = {
    getConfiguration: () => ({
      device: {
        adapterInfo: { vendor: 'intel', device: 'UHD 770', architecture: 'Gen12' },
        features: new Set(),
      },
      format: 'bgra8unorm',
      alphaMode: 'opaque',
      colorSpace: 'srgb',
    }),
  };
  assert.throws(
    () => captureNativeSurfaceAfterFrame(
      context,
      { info: { vendor: 'nvidia', device: 'RTX 4080', architecture: 'Ada' } },
      1,
    ),
    /differs from Surface-compatible adapter request: vendor, device, architecture/,
  );
});
