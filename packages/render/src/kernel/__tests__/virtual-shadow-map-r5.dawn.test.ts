// Real Dawn WebGPU verification for VSM R5 remediation (R5-01 through R5-04):
// - R5-01: Outer-batch submit/abort boundary (1 abort, 4 consecutive aborts, nested batch success,
//   later-view failure in same batch, first retry frame sampling feedback + pixel-aligned cache vs
//   cold reference with independent left/right caster edits, and single-frame submitFault).
// - R5-02: Resource-owner `native_buffer` handle delivery without monkey-patching `device.createBuffer`,
//   verified with RHI Debug capture OFF and ON (single queue.submit per frame, 496B copyBufferToBuffer,
//   zero validation errors).
// - R5-03: Visible receiver surface verification of explicit tier selection (`radial-3d` dynamic toggle,
//   disabled-dynamic `resolutionLodBias=1` -> 7.2m outer, default 2-level continuous 0 -> tiny bias ->
//   recovery, `nearRadiusRatio`, custom function policy).
// - R5-04: 4-way discontinuity matrix on real GPU (light-rotation-only, teleport-only, simultaneous
//   light rotation + teleport, explicit `historyVersion` cut) with pending high-pressure sample ready.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import {
  type KernelSubmitFault,
  kernelMat4LookAt,
  type VirtualShadowMapOptions,
} from '@forgeax/engine-render-kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import {
  attachGpuDeviceRecorder,
  buildFrameModel,
  decodeTape,
  type RecorderAttachment,
  summarizeFrame,
} from '@forgeax/engine-rhi-debug';
import { propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { ANTIALIAS_NONE, Camera } from '../../components/camera';
import {
  DirectionalLight,
  DirectionalShadowFilterValue,
  MeshFilter,
  MeshRenderer,
  Skylight,
} from '../../components/index';
import { Materials } from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernelWithDevice } from './owned-kernel.fixture';

const SKIP_DAWN = process.env.FORGEAX_SKIP_DAWN === '1';

function mustDefined<T>(value: T | null | undefined, label = 'value'): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

function lookAtRotation(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
): [number, number, number, number] {
  const view = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  // Camera world basis columns are rows of view matrix
  const r00 = view[0] ?? 1;
  const r01 = view[4] ?? 0;
  const r02 = view[8] ?? 0;
  const r10 = view[1] ?? 0;
  const r11 = view[5] ?? 1;
  const r12 = view[9] ?? 0;
  const r20 = view[2] ?? 0;
  const r21 = view[6] ?? 0;
  const r22 = view[10] ?? 1;
  const out = quat.create();
  const tr = r00 + r11 + r22;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1.0) * 2;
    out[3] = 0.25 * s;
    out[0] = (r21 - r12) / s;
    out[1] = (r02 - r20) / s;
    out[2] = (r10 - r01) / s;
  } else if (r00 > r11 && r00 > r22) {
    const s = Math.sqrt(1.0 + r00 - r11 - r22) * 2;
    out[3] = (r21 - r12) / s;
    out[0] = 0.25 * s;
    out[1] = (r01 + r10) / s;
    out[2] = (r02 + r20) / s;
  } else if (r11 > r22) {
    const s = Math.sqrt(1.0 + r11 - r00 - r22) * 2;
    out[3] = (r02 - r20) / s;
    out[0] = (r01 + r10) / s;
    out[1] = 0.25 * s;
    out[2] = (r12 + r21) / s;
  } else {
    const s = Math.sqrt(1.0 + r22 - r00 - r11) * 2;
    out[3] = (r10 - r01) / s;
    out[0] = (r02 + r20) / s;
    out[1] = (r12 + r21) / s;
    out[2] = 0.25 * s;
  }
  quat.normalize(out, out);
  return [out[0], out[1], out[2], out[3]];
}

function buildSimpleVsmWorld(options?: {
  readonly lightDir?: readonly [number, number, number];
  readonly cameraPos?: readonly [number, number, number];
  readonly cameraTarget?: readonly [number, number, number];
  readonly shadowDistance?: number;
}) {
  const assets = new AssetRegistry();
  const world = new World({ assets });
  const boxMesh = createBoxGeometry(1, 1, 1).unwrap();
  const boxHandle = assets.create(boxMesh).unwrap();
  const groundMat = assets
    .create(Materials.standard({ baseColor: [0.76, 0.76, 0.74, 1], metallic: 0, roughness: 0.9 }))
    .unwrap();
  const casterMat = assets
    .create(Materials.standard({ baseColor: [0.35, 0.45, 0.65, 1], metallic: 0.1, roughness: 0.6 }))
    .unwrap();

  // Ground receiver covering near/mid/outer test points (`[-18..+18]` x `[-24..+6]`) plus distant teleport pad at `x = 48`
  world
    .spawn(
      { component: Transform, data: { pos: [0, -0.5, -10], scale: [36, 1.0, 32] } },
      { component: MeshFilter, data: { assetHandle: boxHandle } },
      { component: MeshRenderer, data: { materials: [groundMat] } },
    )
    .unwrap();
  world
    .spawn(
      { component: Transform, data: { pos: [48, -0.5, -10], scale: [24, 1.0, 24] } },
      { component: MeshFilter, data: { assetHandle: boxHandle } },
      { component: MeshRenderer, data: { materials: [groundMat] } },
    )
    .unwrap();

  // Two independent casters (left & right)
  const leftCaster = world
    .spawn(
      { component: Transform, data: { pos: [-3.2, 2.0, -9.0], scale: [1.4, 4.0, 1.4] } },
      { component: MeshFilter, data: { assetHandle: boxHandle } },
      { component: MeshRenderer, data: { materials: [casterMat] } },
    )
    .unwrap();
  const rightCaster = world
    .spawn(
      { component: Transform, data: { pos: [3.2, 2.0, -9.0], scale: [1.4, 4.0, 1.4] } },
      { component: MeshFilter, data: { assetHandle: boxHandle } },
      { component: MeshRenderer, data: { materials: [casterMat] } },
    )
    .unwrap();

  // Additional pillars covering distant receiver points for R5-03 / R5-04
  for (const [px, pz] of [
    [7.0, -11.0],
    [13.0, -17.0],
    [-8.0, -15.0],
    [48.0, -9.0],
  ] as const) {
    world
      .spawn(
        { component: Transform, data: { pos: [px, 1.5, pz], scale: [1.2, 3.0, 1.2] } },
        { component: MeshFilter, data: { assetHandle: boxHandle } },
        { component: MeshRenderer, data: { materials: [casterMat] } },
      )
      .unwrap();
  }

  const light = world
    .spawn({
      component: DirectionalLight,
      data: {
        direction: [...(options?.lightDir ?? [-0.35, -0.88, -0.32])] as [number, number, number],
        color: [1.0, 0.98, 0.95],
        intensity: 3.5,
        castShadow: true,
        mapSize: 1024,
        cascadeCount: 4,
        shadowDistance: options?.shadowDistance ?? 80,
        shadowFilter: DirectionalShadowFilterValue.pcfVogel,
      },
    })
    .unwrap();

  world.spawn({ component: Skylight, data: { intensity: 0.25 } }).unwrap();

  const camPos = options?.cameraPos ?? ([0, 2.5, 0] as const);
  const camTarget = options?.cameraTarget ?? ([0, 1.2, -12] as const);
  const camera = world
    .spawn(
      {
        component: Transform,
        data: {
          pos: [camPos[0], camPos[1], camPos[2]],
          quat: lookAtRotation(camPos, camTarget),
          scale: [1, 1, 1],
        },
      },
      {
        component: Camera,
        data: {
          fov: 60,
          near: 0.1,
          far: 200,
          antialias: ANTIALIAS_NONE,
          historyVersion: 0,
        },
      },
    )
    .unwrap();

  propagateTransforms(world).unwrap();
  return { world, assets, leftCaster, rightCaster, light, camera };
}

function compareRgba(a: Uint8Array, b: Uint8Array) {
  let maxByteDiff = 0;
  let diffPixels = 0;
  let absSum = 0;
  const pixels = Math.min(a.byteLength, b.byteLength) / 4;
  for (let i = 0; i < pixels; i++) {
    const off = i * 4;
    const dr = Math.abs((a[off] ?? 0) - (b[off] ?? 0));
    const dg = Math.abs((a[off + 1] ?? 0) - (b[off + 1] ?? 0));
    const db = Math.abs((a[off + 2] ?? 0) - (b[off + 2] ?? 0));
    const m = Math.max(dr, dg, db);
    if (m > 0) diffPixels += 1;
    if (m > maxByteDiff) maxByteDiff = m;
    absSum += (dr + dg + db) / (3 * 255);
  }
  return { maxByteDiff, diffPixels, mae: pixels > 0 ? absSum / pixels : 0 };
}

describe.skipIf(SKIP_DAWN)('Virtual Shadow Map R5 Remediation (Real Dawn WebGPU)', () => {
  it('R5-01: outer-batch submit/abort boundary (1 abort, 4 consecutive aborts, nested batch, later-view failure, pixel-aligned retry vs cold ref, single-frame submitFault)', async () => {
    let activeFault: KernelSubmitFault | undefined;
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
      validation: true,
      submitFault: () => activeFault,
    });
    const scene = buildSimpleVsmWorld();
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      hdrFormat: 'rgba16float',
      outputFormat: 'rgba8unorm',
      autoSyncAssets: true,
      autoSyncEcsFeatures: true,
    }).unwrap();
    native.pushErrorScope('validation');

    const vsmOpts: VirtualShadowMapOptions = {
      enabled: true,
      clipmapLevels: 3,
      firstLevelExtent: 32,
      middleLevelExtent: 64,
      maxPhysicalPages: 256,
      dynamicBudget: { enabled: true },
    };

    try {
      // Establish initial committed Frame 1
      host
        .renderWorld(scene.world, {
          width: 192,
          height: 128,
          renderPath: 'deferred',
          virtualShadowMap: vsmOpts,
        })
        .unwrap();
      await native.queue.onSubmittedWorkDone();
      await new Promise((r) => setTimeout(r, 0));

      const baseDiag = mustDefined(host.getVirtualShadowMapDiagnostics());
      const basePool = mustDefined(kernel.assets.getFrameReadbackPoolStats?.());
      expect(baseDiag.submissionState).toBe('committed');
      expect(baseDiag.dynamicBudget.feedbackReadbacksIssued).toBe(1);
      expect(basePool.mapAsyncCalls).toBe(1);

      // Run 1 abort, then 3 more consecutive aborts (4 total) while editing left caster
      for (let i = 0; i < 4; i++) {
        scene.world
          .set(scene.leftCaster, Transform, { pos: [-3.2 - (i + 1) * 0.4, 2.0, -9.0] })
          .unwrap();
        propagateTransforms(scene.world).unwrap();

        host.beginFrameBatch();
        host
          .renderWorld(scene.world, {
            width: 192,
            height: 128,
            renderPath: 'deferred',
            virtualShadowMap: vsmOpts,
          })
          .unwrap();
        host.abortFrameBatch();

        const afterAbortDiag = mustDefined(host.getVirtualShadowMapDiagnostics());
        const afterAbortPool = mustDefined(kernel.assets.getFrameReadbackPoolStats?.());
        expect(afterAbortDiag.submissionState).toBe('discarded');
        expect(afterAbortDiag.dynamicBudget.feedbackReadbacksIssued).toBe(1);
        expect(afterAbortPool.mapAsyncCalls).toBe(1);
        expect(afterAbortPool.stagedInFrameSlots).toBe(0);
      }

      // Nested batch success: outer begin -> inner begin -> view 1 -> inner end -> view 2 -> outer end
      host.beginFrameBatch();
      host.beginFrameBatch();
      host
        .renderWorld(scene.world, {
          width: 192,
          height: 128,
          renderPath: 'deferred',
          virtualShadowMap: vsmOpts,
        })
        .unwrap();
      host.endFrameBatch().unwrap(); // inner end: NOT submitted yet!
      expect(mustDefined(kernel.assets.getFrameReadbackPoolStats?.()).mapAsyncCalls).toBe(1);
      expect(mustDefined(host.getVirtualShadowMapDiagnostics()).submissionState).toBe('prepared');
      host
        .renderWorld(scene.world, {
          width: 192,
          height: 128,
          renderPath: 'deferred',
          virtualShadowMap: vsmOpts,
        })
        .unwrap();
      host.endFrameBatch().unwrap(); // outer end: submits!
      expect(
        mustDefined(kernel.assets.getFrameReadbackPoolStats?.()).mapAsyncCalls,
      ).toBeGreaterThan(1);
      expect(mustDefined(host.getVirtualShadowMapDiagnostics()).submissionState).toBe('committed');
      await native.queue.onSubmittedWorkDone();
      await new Promise((r) => setTimeout(r, 0));

      const published = mustDefined(host.getVirtualShadowMapDiagnostics());
      // Later-view failure inside same batch:
      // View 1 edits LEFT caster & succeeds in batch; View 2 edits RIGHT caster & hits submitFault -> abortFrameBatch!
      const mapCallsBeforeTwoViewAbort = mustDefined(
        kernel.assets.getFrameReadbackPoolStats?.(),
      ).mapAsyncCalls;
      scene.world.set(scene.leftCaster, Transform, { pos: [-1.8, 2.0, -7.5] }).unwrap();
      propagateTransforms(scene.world).unwrap();

      host.beginFrameBatch();
      host
        .renderWorld(scene.world, {
          width: 192,
          height: 128,
          renderPath: 'deferred',
          virtualShadowMap: vsmOpts,
        })
        .unwrap();

      scene.world.set(scene.rightCaster, Transform, { pos: [1.9, 2.0, -10.5] }).unwrap();
      propagateTransforms(scene.world).unwrap();

      activeFault = { code: 'r5-later-before-raw' };
      const view2Res = host.renderWorld(scene.world, {
        width: 192,
        height: 128,
        renderPath: 'deferred',
        virtualShadowMap: vsmOpts,
      });
      activeFault = undefined;
      expect(view2Res.ok).toBe(false);
      if (!view2Res.ok) {
        expect(view2Res.error.code).toBe('kernel-backend-runtime-error');
        expect(view2Res.error.owner).toBe('WasmWgpuRenderKernel');
        expect(view2Res.error.expected).toBe('r5-later-before-raw');
      }
      host.abortFrameBatch();

      expect(mustDefined(host.getVirtualShadowMapDiagnostics()).submissionState).toBe('discarded');
      expect(mustDefined(kernel.assets.getFrameReadbackPoolStats?.()).mapAsyncCalls).toBe(
        mapCallsBeforeTwoViewAbort,
      );

      // First retry frame: MUST immediately sample feedback AND match cold-start reference pixel-for-pixel!
      const retryRes = host
        .renderWorld(scene.world, {
          width: 192,
          height: 128,
          renderPath: 'deferred',
          virtualShadowMap: vsmOpts,
          readbackTicketId: 901,
        })
        .unwrap();
      expect(mustDefined(kernel.assets.getFrameReadbackPoolStats?.()).mapAsyncCalls).toBe(
        mapCallsBeforeTwoViewAbort + 1,
      );
      expect(mustDefined(host.getVirtualShadowMapDiagnostics()).submissionState).toBe('committed');
      // The controller cannot assume that abort undid an accepted view on every backend.
      const retryDiag = mustDefined(host.getVirtualShadowMapDiagnostics());
      expect(retryDiag.fullLayerInvalidated).toBe(true);
      expect(mustDefined(retryDiag.buffers).depthPoolBuffer).toBe(
        mustDefined(published.buffers).depthPoolBuffer,
      );
      expect(retryDiag.cacheMode).toBe('uncached');
      expect(retryDiag.resetReason).toBe('manual-invalidation');
      expect(retryDiag.invalidationReasons).toContain('manual-invalidation');
      expect(retryDiag.invalidRectCount).toBe(0);
      expect(retryDiag.committedSubmissionSerial).toBe(published.committedSubmissionSerial + 1);
      expect(retryDiag.projectionGeneration).toBeGreaterThan(published.projectionGeneration);
      const retryImg = (await host.readbackTicket(901)).unwrap();
      expect(retryRes.frameId).toBeGreaterThan(0);

      // Single-frame submitFault outside batch still works cleanly
      scene.world.set(scene.leftCaster, Transform, { pos: [-1.8, 2.0, -7.5] }).unwrap();
      activeFault = { code: 'r5-single-before-raw' };
      const singleFail = host.renderWorld(scene.world, {
        width: 192,
        height: 128,
        renderPath: 'deferred',
        virtualShadowMap: vsmOpts,
      });
      activeFault = undefined;
      expect(singleFail.ok).toBe(false);
      if (!singleFail.ok) {
        expect(singleFail.error.code).toBe('kernel-backend-runtime-error');
        expect(singleFail.error.owner).toBe('WasmWgpuRenderKernel');
        expect(singleFail.error.expected).toBe('r5-single-before-raw');
      }
      expect(mustDefined(host.getVirtualShadowMapDiagnostics()).submissionState).toBe('discarded');

      // Cold-start reference on the exact same edited left + right caster state
      host.invalidateVirtualShadowMap('all');
      host
        .renderWorld(scene.world, {
          width: 192,
          height: 128,
          renderPath: 'deferred',
          virtualShadowMap: vsmOpts,
          readbackTicketId: 902,
        })
        .unwrap();
      const coldImg = (await host.readbackTicket(902)).unwrap();
      expect(retryImg.format).toBe(coldImg.format);
      for (const image of [retryImg, coldImg]) {
        expect([image.width, image.height, image.pixels.byteLength]).toEqual([
          192,
          128,
          192 * 128 * 4,
        ]);
      }

      const diff = compareRgba(retryImg.pixels, coldImg.pixels);
      expect(diff.maxByteDiff).toBe(0);
      expect(diff.diffPixels).toBe(0);

      // The first view fails before the raw submit, with the published pool unchanged.
      const cold = mustDefined(host.getVirtualShadowMapDiagnostics());
      const next = {
        width: 192,
        height: 128,
        renderPath: 'deferred' as const,
        virtualShadowMap: vsmOpts,
      };
      scene.world.set(scene.leftCaster, Transform, { pos: [-3.6, 2.0, -9.0] }).unwrap();
      propagateTransforms(scene.world).unwrap();
      host.beginFrameBatch();
      activeFault = { code: 'r5-first-before-raw' };
      const firstFailed = host.renderWorld(scene.world, next);
      activeFault = undefined;
      expect(firstFailed.ok).toBe(false);
      if (!firstFailed.ok) {
        expect(firstFailed.error.code).toBe('kernel-backend-runtime-error');
        expect(firstFailed.error.owner).toBe('WasmWgpuRenderKernel');
        expect(firstFailed.error.expected).toBe('r5-first-before-raw');
      }
      host.abortFrameBatch();
      expect(mustDefined(host.getVirtualShadowMapDiagnostics()).submissionState).toBe('discarded');
      host.renderWorld(scene.world, { ...next, readbackTicketId: 903 }).unwrap();
      const local = mustDefined(host.getVirtualShadowMapDiagnostics());
      expect(local.fullLayerInvalidated).toBe(false);
      expect(mustDefined(local.buffers).depthPoolBuffer).toBe(
        mustDefined(cold.buffers).depthPoolBuffer,
      );
      expect(local.submissionState).toBe('committed');
      expect(local.committedSubmissionSerial).toBe(cold.committedSubmissionSerial + 1);
      expect(local.cacheMode).toBe('cached');
      expect(local.projectionGeneration).toBe(cold.projectionGeneration);
      expect(local.resetReason).toBeNull();
      expect(local.invalidationReasons).toContain('bounds-update');
      expect(local.invalidRectCount).toBeGreaterThan(0);
      const retained = (await host.readbackTicket(903)).unwrap();
      host.invalidateVirtualShadowMap('all');
      host.renderWorld(scene.world, { ...next, readbackTicketId: 904 }).unwrap();
      const refreshed = (await host.readbackTicket(904)).unwrap();
      expect(retained.format).toBe(refreshed.format);
      for (const image of [retained, refreshed]) {
        expect([image.width, image.height, image.pixels.byteLength]).toEqual([
          192,
          128,
          192 * 128 * 4,
        ]);
      }
      const localDiff = compareRgba(retained.pixels, refreshed.pixels);
      expect(localDiff.maxByteDiff).toBe(0);
      expect(localDiff.diffPixels).toBe(0);

      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      scene.assets.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it('R5-02: native_buffer handle delivery never mutates device.createBuffer and works with RHI Debug capture OFF and ON (single submit per frame)', async () => {
    const vsmOpts: VirtualShadowMapOptions = {
      enabled: true,
      clipmapLevels: 3,
      firstLevelExtent: 32,
      middleLevelExtent: 64,
      maxPhysicalPages: 256,
      dynamicBudget: { enabled: true },
    };

    // Part 1: RHI Debug capture OFF — verify zero mutation of `device.createBuffer`
    {
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
      const scene = buildSimpleVsmWorld();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        autoSyncAssets: true,
        autoSyncEcsFeatures: true,
      }).unwrap();
      native.pushErrorScope('validation');
      try {
        const hadOwnBefore = Object.hasOwn(native, 'createBuffer');
        host
          .renderWorld(scene.world, {
            width: 192,
            height: 128,
            renderPath: 'deferred',
            virtualShadowMap: vsmOpts,
          })
          .unwrap();
        await native.queue.onSubmittedWorkDone();
        await new Promise((r) => setTimeout(r, 0));

        expect(Object.hasOwn(native, 'createBuffer')).toBe(hadOwnBefore);
        const statsOff = mustDefined(kernel.assets.getFrameReadbackPoolStats?.());
        expect(statsOff.capabilityAvailable).toBe(true);
        expect(statsOff.unavailableReason).toBe('none');
        expect(statsOff.allocationFailures).toBe(0);
        expect(statsOff.buffersCreated).toBe(1);
        expect(statsOff.mapAsyncCalls).toBe(1);
        expect(await native.popErrorScope()).toBeNull();
      } finally {
        host.dispose();
        scene.assets.dispose();
        kernel.dispose();
      }
    }

    // Part 2: RHI Debug capture ON — attach recorder at device creation and capture live pooled frame
    {
      let recorder: RecorderAttachment | undefined;
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice({
        validation: true,
        async deviceCreated(device) {
          recorder = (await attachGpuDeviceRecorder(device)).unwrap();
        },
      });
      const scene = buildSimpleVsmWorld();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        autoSyncAssets: true,
        autoSyncEcsFeatures: true,
      }).unwrap();
      native.pushErrorScope('validation');
      try {
        const rec = mustDefined(recorder);
        // Warmup 1 frame so steady-state pooled slot is allocated under RHI recorder
        host
          .renderWorld(scene.world, {
            width: 192,
            height: 128,
            renderPath: 'deferred',
            virtualShadowMap: vsmOpts,
          })
          .unwrap();
        await native.queue.onSubmittedWorkDone();
        await new Promise((r) => setTimeout(r, 0));

        const pending = rec.captureFrame();
        (await rec.frameBoundary()).unwrap();
        host
          .renderWorld(scene.world, {
            width: 192,
            height: 128,
            renderPath: 'deferred',
            virtualShadowMap: vsmOpts,
          })
          .unwrap();
        (await rec.frameBoundary()).unwrap();
        const captured = (await pending).unwrap();
        await native.queue.onSubmittedWorkDone();
        await new Promise((r) => setTimeout(r, 0));

        const decoded = decodeTape(captured.bytes).unwrap();
        const model = buildFrameModel(decoded);
        const summary = summarizeFrame(model);
        const copy496Count = decoded.events.filter(
          (ev) => ev.kind === 'copyBufferToBuffer' && ev.size === 496,
        ).length;
        const submitCount = decoded.events.filter((ev) => ev.kind === 'submit').length;

        expect(decoded.events.length).toBeGreaterThan(0);
        expect(summary.passCount).toBeGreaterThan(0);
        expect(copy496Count).toBe(1);
        expect(submitCount).toBe(1);

        const statsOn = mustDefined(kernel.assets.getFrameReadbackPoolStats?.());
        expect(statsOn.capabilityAvailable).toBe(true);
        expect(statsOn.allocationFailures).toBe(0);
        expect(statsOn.mapAsyncCalls).toBe(2);
        expect(await native.popErrorScope()).toBeNull();
      } finally {
        recorder?.dispose();
        host.dispose();
        scene.assets.dispose();
        kernel.dispose();
      }
    }
  }, 60_000);

  it('R5-03: real visible receiver surfaces preserve explicit radial-3d, disabled-dynamic resolutionLodBias=1, default 2-level 0->tiny->recovery, nearRadiusRatio, and custom policy', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const scene = buildSimpleVsmWorld({
      cameraPos: [0, 2.5, 0],
      cameraTarget: [0, 0, -14],
      lightDir: [0, -1, 0],
      shadowDistance: 80,
    });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      hdrFormat: 'rgba16float',
      outputFormat: 'rgba8unorm',
      autoSyncAssets: true,
      autoSyncEcsFeatures: true,
    }).unwrap();
    native.pushErrorScope('validation');

    const renderAndRead = async (vsm: VirtualShadowMapOptions, ticket: number) => {
      host.invalidateVirtualShadowMap('all');
      host
        .renderWorld(scene.world, {
          width: 192,
          height: 128,
          renderPath: 'deferred',
          virtualShadowMap: { maxRasterWindows: 256, ...vsm },
          readbackTicketId: ticket,
        })
        .unwrap();
      await native.queue.onSubmittedWorkDone();
      const img = (await host.readbackTicket(ticket)).unwrap();
      const diag = mustDefined(host.getVirtualShadowMapDiagnostics());
      const tel = mustDefined(await host.readVirtualShadowMapTelemetry());
      const attr = mustDefined(await host.readVirtualShadowMapAttribution());
      return { img: img.pixels, diag, tel, attr };
    };

    try {
      // 1. Explicit distanceMetric='radial-3d', bias=0: dynamic OFF vs dynamic ON (bias=0) MUST be identical
      const r1Off = await renderAndRead(
        {
          enabled: true,
          clipmapLevels: 2,
          firstLevelExtent: 32,
          snapPages: 1,
          maxPhysicalPages: 4096,
          attributionStats: true,
          levelSelectionPolicy: { distanceMetric: 'radial-3d', resolutionLodBias: 0 },
          dynamicBudget: { enabled: false },
        },
        910,
      );
      const r1On = await renderAndRead(
        {
          enabled: true,
          clipmapLevels: 2,
          firstLevelExtent: 32,
          snapPages: 1,
          maxPhysicalPages: 4096,
          attributionStats: true,
          levelSelectionPolicy: { distanceMetric: 'radial-3d', resolutionLodBias: 0 },
          dynamicBudget: { enabled: true },
        },
        911,
      );
      expect(r1Off.diag.selectionThresholds.nearMaxDistance).toBe(1e9);
      expect(r1On.diag.selectionThresholds.nearMaxDistance).toBe(1e9);
      expect(r1Off.diag.selectionThresholds.distanceMetric).toBe('radial-3d');
      expect(r1On.diag.selectionThresholds.distanceMetric).toBe('radial-3d');
      expect(r1On.attr.pixelAttribution.wantedByLevel.near).toBe(
        r1Off.attr.pixelAttribution.wantedByLevel.near,
      );
      expect(r1On.attr.pixelAttribution.sampledByLevel.near).toBe(
        r1Off.attr.pixelAttribution.sampledByLevel.near,
      );
      expect(r1On.tel.sampledNearPixels).toBe(r1Off.tel.sampledNearPixels);
      expect(r1On.tel.unmappedPixels).toBe(0);
      expect(r1On.tel.missingPages).toBe(0);
      expect(compareRgba(r1Off.img, r1On.img).maxByteDiff).toBe(0);

      // 2. Disabled-dynamic + resolutionLodBias=1 -> radial-3d, 7.2m (implicit and explicit)
      const r2Implicit = await renderAndRead(
        {
          enabled: true,
          clipmapLevels: 2,
          firstLevelExtent: 32,
          snapPages: 1,
          maxPhysicalPages: 2048,
          attributionStats: true,
          levelSelectionPolicy: { resolutionLodBias: 1 },
          dynamicBudget: { enabled: false },
        },
        912,
      );
      const r2Explicit = await renderAndRead(
        {
          enabled: true,
          clipmapLevels: 2,
          firstLevelExtent: 32,
          snapPages: 1,
          maxPhysicalPages: 2048,
          attributionStats: true,
          levelSelectionPolicy: { distanceMetric: 'radial-3d', resolutionLodBias: 1 },
          dynamicBudget: { enabled: false },
        },
        913,
      );
      expect(r2Implicit.diag.selectionThresholds.distanceMetric).toBe('radial-3d');
      expect(r2Implicit.diag.selectionThresholds.nearMaxDistance).toBeCloseTo(7.2, 5);
      expect(r2Explicit.diag.selectionThresholds.nearMaxDistance).toBeCloseTo(7.2, 5);
      expect(r2Implicit.attr.pixelAttribution.wantedByLevel.outer).toBeGreaterThan(0);
      expect(r2Implicit.tel.sampledOuterPixels).toBeGreaterThan(0);
      expect(r2Implicit.tel.unmappedPixels).toBe(0);
      expect(r2Implicit.tel.missingPages).toBe(0);
      expect(compareRgba(r2Implicit.img, r2Explicit.img).maxByteDiff).toBe(0);

      // 3. Default 2-level: dynamic OFF vs dynamic ON (bias=0) match pixels & actual sampled tiers
      const r3DefOff = await renderAndRead(
        {
          enabled: true,
          clipmapLevels: 2,
          firstLevelExtent: 32,
          snapPages: 1,
          maxPhysicalPages: 4096,
          attributionStats: true,
          dynamicBudget: { enabled: false },
        },
        914,
      );
      const r3DefOn0 = await renderAndRead(
        {
          enabled: true,
          clipmapLevels: 2,
          firstLevelExtent: 32,
          snapPages: 1,
          maxPhysicalPages: 4096,
          attributionStats: true,
          dynamicBudget: { enabled: true },
        },
        915,
      );
      expect(r3DefOn0.tel.sampledNearPixels).toBe(r3DefOff.tel.sampledNearPixels);
      expect(r3DefOn0.tel.sampledOuterPixels).toBe(r3DefOff.tel.sampledOuterPixels);
      expect(r3DefOn0.tel.unmappedPixels).toBe(0);
      expect(r3DefOn0.tel.missingPages).toBe(0);
      expect(compareRgba(r3DefOff.img, r3DefOn0.img).maxByteDiff).toBe(0);

      // 4. Default 2-level continuous 0 -> tiny positive bias -> recovery on real visible surfaces
      const origPoll = mustDefined(kernel.assets.pollReadBuffer);
      let injectedPhase: 'tiny-over' | 'low' = 'tiny-over';
      (kernel.assets as { pollReadBuffer: typeof origPoll }).pollReadBuffer = (ticket) => {
        const bytes = origPoll(ticket);
        if (bytes !== undefined) {
          const patched = new Uint8Array(bytes.byteLength);
          const u32 = new Uint32Array(patched.buffer);
          // 2048 capacity * 0.85 = 1740.8; 1748 gives tiny over-budget load ~0.8535 -> tiny positive bias
          u32[0] = injectedPhase === 'tiny-over' ? 1748 : 400;
          u32[2] = u32[0];
          return patched;
        }
        return bytes;
      };
      try {
        // Seed dynamic session at bias=0
        host
          .renderWorld(scene.world, {
            width: 192,
            height: 128,
            renderPath: 'deferred',
            virtualShadowMap: {
              enabled: true,
              clipmapLevels: 2,
              firstLevelExtent: 32,
              snapPages: 1,
              maxPhysicalPages: 2048,
              attributionStats: true,
              dynamicBudget: { enabled: true },
            },
          })
          .unwrap();
        await native.queue.onSubmittedWorkDone();
        await new Promise((r) => setTimeout(r, 0));

        // Frame with tiny positive bias (> 0, < 0.05) -> smooth boundary without near cliff!
        host
          .renderWorld(scene.world, {
            width: 192,
            height: 128,
            renderPath: 'deferred',
            virtualShadowMap: {
              enabled: true,
              clipmapLevels: 2,
              firstLevelExtent: 32,
              snapPages: 1,
              maxPhysicalPages: 2048,
              attributionStats: true,
              dynamicBudget: { enabled: true },
            },
          })
          .unwrap();
        await native.queue.onSubmittedWorkDone();
        await new Promise((r) => setTimeout(r, 0));
        const tinyDiag = mustDefined(host.getVirtualShadowMapDiagnostics());
        const tinyAttr = mustDefined(await host.readVirtualShadowMapAttribution());
        const tinyTel = mustDefined(await host.readVirtualShadowMapTelemetry());
        expect(tinyDiag.selectionThresholds.effectiveLodBias).toBeGreaterThan(0);
        expect(tinyDiag.selectionThresholds.effectiveLodBias).toBeLessThan(0.05);
        expect(tinyTel.unmappedPixels).toBe(0);
        // Smooth transition: near sampled pixels stay close to bias=0 (no sudden radial cliff!)
        expect(tinyTel.sampledNearPixels).toBeGreaterThan(r3DefOn0.tel.sampledNearPixels * 0.9);
        expect(tinyAttr.pixelAttribution.sampledByLevel.near).toBe(tinyTel.sampledNearPixels);

        // Relieve pressure past default 10-frame hysteresis hold and verify monotonic recovery toward 0
        injectedPhase = 'low';
        let prevBias = tinyDiag.selectionThresholds.effectiveLodBias;
        let recoveredBias = prevBias;
        for (let f = 0; f < 24; f++) {
          host
            .renderWorld(scene.world, {
              width: 192,
              height: 128,
              renderPath: 'deferred',
              virtualShadowMap: {
                enabled: true,
                clipmapLevels: 2,
                firstLevelExtent: 32,
                snapPages: 1,
                maxPhysicalPages: 2048,
                attributionStats: true,
                dynamicBudget: { enabled: true },
              },
            })
            .unwrap();
          await native.queue.onSubmittedWorkDone();
          await new Promise((r) => setTimeout(r, 0));
          recoveredBias = mustDefined(host.getVirtualShadowMapDiagnostics()).selectionThresholds
            .effectiveLodBias;
          expect(recoveredBias).toBeLessThanOrEqual(prevBias + 1e-6);
          prevBias = recoveredBias;
        }
        expect(recoveredBias).toBeLessThan(tinyDiag.selectionThresholds.effectiveLodBias);
      } finally {
        (kernel.assets as { pollReadBuffer: typeof origPoll }).pollReadBuffer = origPoll;
      }

      // 5. Explicit nearRadiusRatio & custom function policy
      const r4Ratio = await renderAndRead(
        {
          enabled: true,
          clipmapLevels: 2,
          firstLevelExtent: 32,
          snapPages: 1,
          maxPhysicalPages: 2048,
          attributionStats: true,
          levelSelectionPolicy: { nearRadiusRatio: 0.3 },
          dynamicBudget: { enabled: true },
        },
        916,
      );
      expect(r4Ratio.diag.selectionThresholds.nearMaxDistance).toBeCloseTo(9.6, 5);
      expect(r4Ratio.tel.unmappedPixels).toBe(0);
      expect(r4Ratio.tel.missingPages).toBe(0);

      const r4Custom = await renderAndRead(
        {
          enabled: true,
          clipmapLevels: 2,
          firstLevelExtent: 32,
          snapPages: 1,
          maxPhysicalPages: 2048,
          attributionStats: true,
          levelSelectionPolicy: () => ({
            nearMaxDistance: 8.5,
            middleMaxDistance: 8.5,
            distanceMetric: 'radial-3d',
          }),
          dynamicBudget: { enabled: true },
        },
        917,
      );
      expect(r4Custom.diag.selectionThresholds.nearMaxDistance).toBeCloseTo(8.5, 5);
      expect(r4Custom.tel.unmappedPixels).toBe(0);
      expect(r4Custom.tel.missingPages).toBe(0);

      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      scene.assets.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it('R5-04: real Dawn 4-way matrix (light-rotation-only, teleport-only, rotation+teleport, historyVersion cut) with ready high-pressure sample and zero stale-depth hits', async () => {
    const rad = (0.05 * Math.PI) / 180;
    const rotLight: [number, number, number] = [Math.sin(rad), -Math.cos(rad), 0];

    const runGpuCase = async (mode: 'rotate-only' | 'teleport-only' | 'both' | 'history-cut') => {
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
      const scene = buildSimpleVsmWorld({
        cameraPos: [0, 2.5, 0],
        cameraTarget: [0, 1.0, -14],
        lightDir: [0, -1, 0],
        shadowDistance: 80,
      });
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        autoSyncAssets: true,
        autoSyncEcsFeatures: true,
      }).unwrap();
      native.pushErrorScope('validation');

      const vsmOpts: VirtualShadowMapOptions = {
        enabled: true,
        clipmapLevels: 3,
        firstLevelExtent: 32,
        middleLevelExtent: 64,
        snapPages: 1,
        maxPhysicalPages: 512,
        dynamicBudget: { enabled: true },
      };

      // Wrap pollReadBuffer to inject a realistic high-pressure (768/512) counter payload for Frame 1's real GPU ticket!
      const origPoll = mustDefined(kernel.assets.pollReadBuffer);
      let firstTicketInjected = false;
      (kernel.assets as { pollReadBuffer: typeof origPoll }).pollReadBuffer = (ticket) => {
        const bytes = origPoll(ticket);
        if (bytes !== undefined && !firstTicketInjected) {
          firstTicketInjected = true;
          const patched = bytes.slice();
          const u32 = new Uint32Array(patched.buffer);
          u32[0] = 768; // requestedPages
          u32[2] = 512; // allocatedPages
          u32[11] = 256; // poolShortagePages
          return patched;
        }
        return bytes;
      };

      try {
        // Frame 1: real GPU submission issues real pooled ticket; wait until ready!
        host
          .renderWorld(scene.world, {
            width: 192,
            height: 128,
            renderPath: 'deferred',
            virtualShadowMap: vsmOpts,
          })
          .unwrap();
        await native.queue.onSubmittedWorkDone();
        await new Promise((r) => setTimeout(r, 0));

        // Frame 2: apply test transition right while Frame 1's high-pressure readback is ready
        if (mode === 'rotate-only' || mode === 'both') {
          scene.world.set(scene.light, DirectionalLight, { direction: rotLight }).unwrap();
        }
        if (mode === 'teleport-only' || mode === 'both') {
          scene.world
            .set(scene.camera, Transform, {
              pos: [48, 2.5, 0],
              quat: lookAtRotation([48, 2.5, 0], [48, 1.0, -14]),
            })
            .unwrap();
          propagateTransforms(scene.world).unwrap();
        }
        if (mode === 'history-cut') {
          scene.world.set(scene.camera, Camera, { historyVersion: 1 }).unwrap();
        }

        host
          .renderWorld(scene.world, {
            width: 192,
            height: 128,
            renderPath: 'deferred',
            virtualShadowMap: vsmOpts,
          })
          .unwrap();
        await native.queue.onSubmittedWorkDone();
        await new Promise((r) => setTimeout(r, 0));

        const d2 = mustDefined(host.getVirtualShadowMapDiagnostics());
        const own2 = mustDefined(await host.readVirtualShadowMapOwnership());
        expect(await native.popErrorScope()).toBeNull();
        return {
          f2Bias: d2.dynamicBudget.currentLodBias,
          f2Applied: d2.dynamicBudget.feedbackUpdatesApplied,
          f2Dropped: d2.dynamicBudget.droppedStaleFeedbacks,
          f2CacheMode: d2.cacheMode,
          staleMapped: own2.staleProjectionMappedPages,
          oldHits: own2.oldProjectionValidHits,
        };
      } finally {
        (kernel.assets as { pollReadBuffer: typeof origPoll }).pollReadBuffer = origPoll;
        host.dispose();
        scene.assets.dispose();
        kernel.dispose();
      }
    };

    const rot = await runGpuCase('rotate-only');
    expect(rot.f2CacheMode).toBe('uncached');
    expect(rot.f2Bias).toBeGreaterThan(0);
    expect(rot.f2Applied).toBe(1);
    expect(rot.f2Dropped).toBe(0);
    expect(rot.staleMapped).toBe(0);
    expect(rot.oldHits).toBe(0);

    const tele = await runGpuCase('teleport-only');
    expect(tele.f2Bias).toBe(0);
    expect(tele.f2Applied).toBe(0);
    expect(tele.f2Dropped).toBe(1);
    expect(tele.staleMapped).toBe(0);
    expect(tele.oldHits).toBe(0);

    const both = await runGpuCase('both');
    expect(both.f2CacheMode).toBe('uncached');
    expect(both.f2Bias).toBe(0);
    expect(both.f2Applied).toBe(0);
    expect(both.f2Dropped).toBe(1);
    expect(both.staleMapped).toBe(0);
    expect(both.oldHits).toBe(0);

    const cut = await runGpuCase('history-cut');
    expect(cut.f2Bias).toBe(0);
    expect(cut.f2Applied).toBe(0);
    expect(cut.f2Dropped).toBe(1);
    expect(cut.staleMapped).toBe(0);
    expect(cut.oldHits).toBe(0);
  }, 90_000);

  it('R6-01 & R6-03: real Host multi-view batch survives off->on VSM and dynamicBudget toggles, preserves committed readback identity before flush, and matches cold reference pixel-for-pixel on retry', async () => {
    const vsmDynOn: VirtualShadowMapOptions = {
      enabled: true,
      clipmapLevels: 3,
      firstLevelExtent: 32,
      middleLevelExtent: 64,
      maxPhysicalPages: 256,
      dynamicBudget: { enabled: true },
    };
    const vsmDynOff: VirtualShadowMapOptions = {
      ...vsmDynOn,
      dynamicBudget: { enabled: false },
    };

    // Cold reference RGBA for the target pose after leftCaster shift
    const renderColdRef = async (shiftX: number, matchedLodBias = 0): Promise<Uint8Array> => {
      const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
      const scene = buildSimpleVsmWorld();
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        hdrFormat: 'rgba16float',
        outputFormat: 'rgba8unorm',
        autoSyncAssets: true,
        autoSyncEcsFeatures: true,
      }).unwrap();
      try {
        scene.world
          .set(scene.leftCaster, Transform, { pos: [shiftX, 2.0, -7.5], scale: [1.4, 4.0, 1.4] })
          .unwrap();
        propagateTransforms(scene.world).unwrap();
        host
          .renderWorld(scene.world, {
            width: 192,
            height: 128,
            renderPath: 'deferred',
            virtualShadowMap:
              matchedLodBias > 0
                ? {
                    ...vsmDynOn,
                    dynamicBudget: { enabled: false },
                    levelSelectionPolicy: {
                      distanceMetric: 'radial-3d',
                      resolutionLodBias: matchedLodBias,
                    },
                  }
                : vsmDynOn,
            readbackTicketId: 950,
          })
          .unwrap();
        await native.queue.onSubmittedWorkDone();
        return new Uint8Array((await host.readbackTicket(950)).unwrap().pixels);
      } finally {
        host.dispose();
        scene.assets.dispose();
        kernel.dispose();
      }
    };

    const coldRefAfterShift = await renderColdRef(-1.2);

    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const scene = buildSimpleVsmWorld();
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      hdrFormat: 'rgba16float',
      outputFormat: 'rgba8unorm',
      autoSyncAssets: true,
      autoSyncEcsFeatures: true,
    }).unwrap();
    native.pushErrorScope('validation');

    try {
      // Frame 1: committed VSM + dynamicBudget ON
      host
        .renderWorld(scene.world, {
          width: 192,
          height: 128,
          renderPath: 'deferred',
          virtualShadowMap: vsmDynOn,
        })
        .unwrap();
      await native.queue.onSubmittedWorkDone();
      await new Promise((r) => setTimeout(r, 0));

      const f1Diag = mustDefined(host.getVirtualShadowMapDiagnostics());
      expect(f1Diag.committedSubmissionSerial).toBe(1);
      expect(f1Diag.dynamicBudget.feedbackReadbacksIssued).toBe(1);
      const f1Tel = await host.readVirtualShadowMapTelemetry();
      expect(f1Tel?.frameIndex).toBe(1);

      // Move caster before multi-view aborted batch (dirty edit AND scene GPU upload must NOT be lost!)
      scene.world
        .set(scene.leftCaster, Transform, { pos: [-1.2, 2.0, -7.5], scale: [1.4, 4.0, 1.4] })
        .unwrap();
      propagateTransforms(scene.world).unwrap();

      // Multi-view outer batch: View A disables VSM (offscreen pass), View B restores VSM (main view)
      host.beginFrameBatch();
      host
        .renderWorld(scene.world, {
          width: 128,
          height: 128,
          renderPath: 'deferred',
          virtualShadowMap: false,
        })
        .unwrap();
      host
        .renderWorld(scene.world, {
          width: 192,
          height: 128,
          renderPath: 'deferred',
          virtualShadowMap: vsmDynOn,
        })
        .unwrap();

      // R6-03: Before outer flush, diagnostics & external readbacks MUST obey committed identity (Frame 1)
      const midDiag = mustDefined(host.getVirtualShadowMapDiagnostics());
      expect(midDiag.submissionState).toBe('prepared');
      expect(midDiag.committedSubmissionSerial).toBe(1);
      expect(await host.readVirtualShadowMapOwnership()).toBeUndefined();
      expect(await host.readVirtualShadowMapAttribution()).toBeUndefined();
      expect((await host.readVirtualShadowMapTelemetry())?.frameIndex).toBe(1);

      // Abort the multi-view batch
      host.abortFrameBatch();
      await native.queue.onSubmittedWorkDone();

      const afterAbortDiag = mustDefined(host.getVirtualShadowMapDiagnostics());
      expect(afterAbortDiag.committedSubmissionSerial).toBe(1);
      expect(afterAbortDiag.dynamicBudget.feedbackReadbacksIssued).toBe(1);
      expect(afterAbortDiag.dynamicBudget.inFlightCount).toBe(0);
      expect(afterAbortDiag.lastCompletedGpuTelemetry?.frameIndex).toBe(1);
      const poolAfterAbort = mustDefined(kernel.assets.getFrameReadbackPoolStats?.());
      expect(poolAfterAbort.stagedInFrameSlots).toBe(0);
      expect(poolAfterAbort.pendingMapSlots).toBe(0);

      // First retry frame: MUST cold-rebuild cleanly, sample feedback immediately, and match coldRef pixel-for-pixel
      host
        .renderWorld(scene.world, {
          width: 192,
          height: 128,
          renderPath: 'deferred',
          virtualShadowMap: vsmDynOn,
          readbackTicketId: 951,
        })
        .unwrap();
      await native.queue.onSubmittedWorkDone();
      await new Promise((r) => setTimeout(r, 0));

      const retryDiag = mustDefined(host.getVirtualShadowMapDiagnostics());
      expect(retryDiag.cacheMode).toBe('uncached');
      expect(retryDiag.committedSubmissionSerial).toBe(2);
      expect(retryDiag.dynamicBudget.feedbackReadbacksIssued).toBe(2);
      expect(retryDiag.dynamicBudget.inFlightCount).toBe(1);
      const retryPx = (await host.readbackTicket(951)).unwrap().pixels;
      const retryDiff = compareRgba(retryPx, coldRefAfterShift);
      expect(retryDiff.maxByteDiff).toBe(0);
      expect(retryDiff.diffPixels).toBe(0);

      // Second multi-view batch: View A toggles dynamicBudget OFF, View B toggles dynamicBudget ON -> ABORT
      host.beginFrameBatch();
      host
        .renderWorld(scene.world, {
          width: 192,
          height: 128,
          renderPath: 'deferred',
          virtualShadowMap: vsmDynOff,
        })
        .unwrap();
      host
        .renderWorld(scene.world, {
          width: 192,
          height: 128,
          renderPath: 'deferred',
          virtualShadowMap: vsmDynOn,
        })
        .unwrap();
      expect(mustDefined(host.getVirtualShadowMapDiagnostics()).submissionState).toBe('prepared');
      expect(
        mustDefined(host.getVirtualShadowMapDiagnostics()).dynamicBudget.feedbackReadbacksIssued,
      ).toBe(2);
      host.abortFrameBatch();

      const afterToggleAbort = mustDefined(host.getVirtualShadowMapDiagnostics());
      expect(afterToggleAbort.committedSubmissionSerial).toBe(2);
      expect(afterToggleAbort.dynamicBudget.feedbackReadbacksIssued).toBe(2);
      expect(afterToggleAbort.dynamicBudget.inFlightCount).toBe(0);
      expect(mustDefined(kernel.assets.getFrameReadbackPoolStats?.()).stagedInFrameSlots).toBe(0);

      // Third multi-view batch: View A dynamicBudget OFF, View B dynamicBudget ON -> COMMIT succeeds cleanly
      host.beginFrameBatch();
      host
        .renderWorld(scene.world, {
          width: 192,
          height: 128,
          renderPath: 'deferred',
          virtualShadowMap: vsmDynOff,
        })
        .unwrap();
      host
        .renderWorld(scene.world, {
          width: 192,
          height: 128,
          renderPath: 'deferred',
          virtualShadowMap: vsmDynOn,
        })
        .unwrap();
      host.endFrameBatch().unwrap();
      await native.queue.onSubmittedWorkDone();
      await new Promise((r) => setTimeout(r, 0));

      const committedDiag = mustDefined(host.getVirtualShadowMapDiagnostics());
      expect(committedDiag.submissionState).toBe('committed');
      expect(committedDiag.dynamicBudget.feedbackReadbacksIssued).toBe(3);
      expect(committedDiag.dynamicBudget.inFlightCount).toBe(1);
      const committedOwn = await host.readVirtualShadowMapOwnership();
      expect(committedOwn?.committedSubmissionSerial).toBe(committedDiag.committedSubmissionSerial);

      // Single-view aborted batch with moved caster also preserves scene GPU upload vs independent cold reference
      const activeBiasBeforeRetry =
        host.getVirtualShadowMapDiagnostics()?.dynamicBudget.currentLodBias ?? 0;
      scene.world
        .set(scene.leftCaster, Transform, { pos: [-0.4, 2.0, -7.5], scale: [1.4, 4.0, 1.4] })
        .unwrap();
      propagateTransforms(scene.world).unwrap();
      host.beginFrameBatch();
      host
        .renderWorld(scene.world, {
          width: 192,
          height: 128,
          renderPath: 'deferred',
          virtualShadowMap: vsmDynOn,
        })
        .unwrap();
      host.abortFrameBatch();
      await native.queue.onSubmittedWorkDone();

      host
        .renderWorld(scene.world, {
          width: 192,
          height: 128,
          renderPath: 'deferred',
          virtualShadowMap: vsmDynOn,
          readbackTicketId: 952,
        })
        .unwrap();
      await native.queue.onSubmittedWorkDone();
      const retryBias =
        host.getVirtualShadowMapDiagnostics()?.dynamicBudget.currentLodBias ??
        activeBiasBeforeRetry;
      const coldRefSecondShift = await renderColdRef(-0.4, retryBias);
      const singleAbortRetryPx = (await host.readbackTicket(952)).unwrap().pixels;
      const singleAbortDiff = compareRgba(singleAbortRetryPx, coldRefSecondShift);
      expect(singleAbortDiff.maxByteDiff).toBe(0);
      expect(singleAbortDiff.diffPixels).toBe(0);

      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      scene.assets.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it('defaults virtualShadowMap: true to 3-level 64m/128m clipmap with 1024 pages and prevents foreground outer starvation on an 80m courtyard', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const scene = buildSimpleVsmWorld({
      lightDir: [0.52, -0.58, -0.63],
      cameraPos: [0, 4.5, 4.0],
      cameraTarget: [0, 1.0, -14.0],
      shadowDistance: 110,
    });
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      hdrFormat: 'rgba16float',
      outputFormat: 'rgba8unorm',
      autoSyncAssets: true,
      autoSyncEcsFeatures: true,
    }).unwrap();
    native.pushErrorScope('validation');
    try {
      propagateTransforms(scene.world).unwrap();
      host
        .renderWorld(scene.world, {
          width: 256,
          height: 144,
          renderPath: 'deferred',
          virtualShadowMap: { enabled: true, attributionStats: true },
          readbackTicketId: 990,
        })
        .unwrap();
      await native.queue.onSubmittedWorkDone();
      const diag = mustDefined(host.getVirtualShadowMapDiagnostics());
      expect(diag.active).toBe(true);
      expect(diag.clipmapLevels).toBe(3);
      expect(diag.fullWidth).toBe(64);
      expect(diag.middleFullWidth).toBe(128);
      expect(diag.poolPages).toBe(1024);
      expect(diag.maxRasterWindows).toBe(64);
      const tel = mustDefined(await host.readVirtualShadowMapTelemetry());
      expect(tel.unmappedPixels).toBe(0);
      expect(tel.receiverPixels).toBeGreaterThan(1000);
      const finePixels = tel.sampledNearPixels + tel.sampledMiddlePixels;
      expect(finePixels / tel.receiverPixels).toBeGreaterThan(0.85);
      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      scene.assets.dispose();
      kernel.dispose();
    }
  }, 60_000);
});
