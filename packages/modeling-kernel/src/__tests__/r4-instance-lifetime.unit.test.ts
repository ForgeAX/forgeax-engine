import { readFileSync } from 'node:fs';
import {
  initModelingKernelPolyWasmSync,
  loadModelingKernelPoly,
  modelingKernelPolyWasmUrl,
} from '@forgeax/modeling-kernel/wasm/poly';
import { afterAll, describe, expect, it } from 'vitest';
import {
  createModelingProtocolClient,
  createRustEditMesh,
  createRustTriangleBvh,
  getLoadedModelingKernelTier,
  getModelingKernelWasm,
  initModelingKernelWasm,
  initModelingKernelWasmSync,
  liveRustMeshCount,
  loadModelingKernel,
  modelingKernelWasmUrl,
  rustDrawingMaskIoU,
  unloadModelingKernelWasm,
} from '../index';
import { detectModelingKernelWasmTier } from '../wasm-state';

describe('R4-01/02 instance lifetime, zero-session mesh safety, and capability tiering', () => {
  afterAll(async () => {
    unloadModelingKernelWasm();
    await loadModelingKernel();
  });

  it('blocks upgrade, unload, reinit, and rejects legacy raw fxm1.reset while an ordinary RustEditMesh is live', async () => {
    const polyBytes = readFileSync(modelingKernelPolyWasmUrl());
    const fullBytes = readFileSync(modelingKernelWasmUrl());

    for (const op of ['upgrade', 'unload', 'reinit', 'raw-reset'] as const) {
      unloadModelingKernelWasm();
      await loadModelingKernelPoly();

      const beforeWasm = getModelingKernelWasm();
      const client = createModelingProtocolClient();
      expect('reset' in client).toBe(false);
      const rawTransport = client.transport as unknown as {
        invoke(method: string, payload?: Uint8Array): Uint8Array;
      };
      const boxMesh = createRustEditMesh().unwrap();
      boxMesh.box({ size: [1, 2, 3] }).unwrap();
      expect(boxMesh.counts().faceCount).toBe(6);
      expect(client.info().liveHandles).toBe(1);
      expect(liveRustMeshCount()).toBe(1);

      if (op === 'upgrade') {
        await expect(loadModelingKernel()).rejects.toMatchObject({
          name: 'KernelError',
          code: 'kernel-precondition',
        });
      } else if (op === 'unload') {
        expect(() => unloadModelingKernelWasm()).toThrow(/remain allocated/);
      } else if (op === 'reinit') {
        expect(() => initModelingKernelPolyWasmSync(polyBytes)).toThrow(/remain allocated/);
      } else {
        expect(() => rawTransport.invoke('fxm1.reset')).toThrow(/unknown modeling protocol method/);
        expect(() => rawTransport.invoke('session.create')).toThrow(
          /unknown modeling protocol method/,
        );
        expect(() => rawTransport.invoke('session.destroy', new Uint8Array(8))).toThrow(
          /unknown modeling protocol method/,
        );
      }

      expect(getLoadedModelingKernelTier(), op).toBe('poly');
      expect(getModelingKernelWasm(), op).toBe(beforeWasm);

      const panelMesh = createRustEditMesh().unwrap();
      panelMesh.plane({ width: 1, height: 1, center: [3, 0, 0] }).unwrap();
      expect(panelMesh.rawHandle, op).not.toBe(boxMesh.rawHandle);
      expect(boxMesh.counts().faceCount, op).toBe(6);
      expect(panelMesh.counts().faceCount, op).toBe(1);

      // Disposing the old mesh leaves the fresh mesh live, queryable, and editable.
      boxMesh.dispose();
      expect(panelMesh.counts().faceCount, op).toBe(1);
      expect(panelMesh.box({ size: [1, 2, 3] }).ok, op).toBe(true);
      expect(panelMesh.counts().faceCount, op).toBe(7);

      panelMesh.dispose();
      expect(liveRustMeshCount(), op).toBe(0);
      expect(client.info().liveHandles, op).toBe(0);

      // With zero live handles, upgrading succeeds cleanly while raw fxm1.reset stays rejected.
      expect(() => rawTransport.invoke('fxm1.reset')).toThrow(/unknown modeling protocol method/);
      initModelingKernelWasmSync(fullBytes);
      expect(getLoadedModelingKernelTier(), op).toBe('full');
      unloadModelingKernelWasm();
    }
  });

  it('rejects stale RustEditMesh counts() and views() instead of reading garbage scratch bytes', async () => {
    unloadModelingKernelWasm();
    await loadModelingKernel();

    // Allocate and dispose one mesh first so the next handle has a distinct generation,
    // matching the review probe that previously surfaced garbage scratch face counts (1936028206).
    const first = createRustEditMesh().unwrap();
    first.box({ size: [1, 1, 1] }).unwrap();
    first.dispose();

    const oldMesh = createRustEditMesh().unwrap();
    oldMesh.box({ size: [1, 2, 3] }).unwrap();
    expect(oldMesh.counts().faceCount).toBe(6);

    // Simulate external/low-level destruction of the underlying arena handle without JS dispose().
    const wasm = getModelingKernelWasm();
    expect(wasm).toBeDefined();
    if (!wasm) throw new Error('expected loaded wasm');
    wasm.mk_mesh_dispose(oldMesh.rawHandle);

    // Fill scratch memory with non-zero bytes (ASCII "test" = 0x74736574) before querying counts().
    const scratchPtr = wasm.mk_scratch_ensure(64);
    new Uint32Array(wasm.memory.buffer, scratchPtr, 16).fill(0x7365_7474);

    expect(() => oldMesh.counts()).toThrow(/invalid or has been disposed|invalid-handle/i);
    expect(() => oldMesh.views()).toThrow(/invalid or has been disposed|invalid-handle/i);

    // A newly created mesh receives a strictly different handle and remains unaffected by oldMesh.dispose().
    const fresh = createRustEditMesh().unwrap();
    fresh.plane({ width: 1, height: 1 }).unwrap();
    expect(fresh.rawHandle).not.toBe(oldMesh.rawHandle);
    oldMesh.dispose();
    expect(fresh.counts().faceCount).toBe(1);
    expect(fresh.box({ size: [1, 2, 3] }).ok).toBe(true);
    expect(fresh.counts().faceCount).toBe(7);

    fresh.dispose();
    unloadModelingKernelWasm();
  });

  it('protects RustTriangleBvh across unload and same-tier reinit', async () => {
    unloadModelingKernelWasm();
    const fullBytes = readFileSync(modelingKernelWasmUrl());
    initModelingKernelWasmSync(fullBytes);

    const triPos = new Float64Array([-1, -1, 0, 1, -1, 0, 0, 1, 0]);
    const triIdx = new Uint32Array([0, 1, 2]);

    const bvh = createRustTriangleBvh(triPos, triIdx).unwrap();
    expect(createModelingProtocolClient().info().liveHandles).toBeGreaterThanOrEqual(1);

    // Live TriangleBvh blocks unload and same-tier reinit; raw fxm1.reset is rejected as unknown.
    const rawTransport = createModelingProtocolClient().transport as unknown as {
      invoke(method: string, payload?: Uint8Array): Uint8Array;
    };
    expect(() => unloadModelingKernelWasm()).toThrow(/remain allocated/);
    expect(() => initModelingKernelWasmSync(fullBytes)).toThrow(/remain allocated/);
    expect(() => rawTransport.invoke('fxm1.reset')).toThrow(/unknown modeling protocol method/);
    expect(bvh.raycast([0, 0, 2], [0, 0, -1], 10).unwrap()).toBeDefined();

    // Disposing releases all handles and permits clean re-init.
    bvh.dispose();
    expect(createModelingProtocolClient().info().liveHandles).toBe(0);
    initModelingKernelWasmSync(fullBytes);
    const bvh2 = createRustTriangleBvh(triPos, triIdx).unwrap();
    expect(bvh2.raycast([0, 0, 2], [0, 0, -1], 10).unwrap()).toBeDefined();
    bvh2.dispose();
    unloadModelingKernelWasm();
  });

  it('rejects late-arriving async wasm replacement when a mesh is created while loading is in flight', async () => {
    unloadModelingKernelWasm();
    await loadModelingKernelPoly();

    let resolveBytes!: (value: BufferSource) => void;
    const delayedBytes = new Promise<BufferSource>((resolve) => {
      resolveBytes = resolve;
    });

    // Start async replacement while 0 handles are live.
    const inFlight = initModelingKernelWasm(delayedBytes);

    // Before the async source resolves, allocate an ordinary EditMesh.
    const mesh = createRustEditMesh().unwrap();
    try {
      mesh.box({ size: [1, 1, 1] }).unwrap();

      resolveBytes(readFileSync(modelingKernelWasmUrl()));
      await expect(inFlight).rejects.toMatchObject({
        name: 'KernelError',
        code: 'kernel-precondition',
      });

      // Active poly instance and live mesh remain valid.
      expect(getLoadedModelingKernelTier()).toBe('poly');
      expect(mesh.counts().faceCount).toBe(6);
    } finally {
      mesh.dispose();
      unloadModelingKernelWasm();
    }
  });

  it('rejects empty or non-FXM1 WASM modules without polluting the active singleton', async () => {
    unloadModelingKernelWasm();
    const emptyWasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

    expect(() => initModelingKernelPolyWasmSync(emptyWasm)).toThrow(
      /missing required modeling-kernel ABI/,
    );
    expect(getLoadedModelingKernelTier()).toBeUndefined();
    expect(() => initModelingKernelWasmSync(emptyWasm)).toThrow(
      /missing required modeling-kernel ABI/,
    );
    expect(getLoadedModelingKernelTier()).toBeUndefined();
    await expect(initModelingKernelWasm(emptyWasm)).rejects.toMatchObject({
      name: 'KernelError',
      code: 'kernel-invalid-value',
    });
    expect(getLoadedModelingKernelTier()).toBeUndefined();

    // Active poly instance stays intact if a bad module is rejected later.
    await loadModelingKernelPoly();
    const client = createModelingProtocolClient();
    const infoBefore = client.info();
    expect(infoBefore.compiledFeatures).toEqual(['runtime-poly']);
    expect('liveSessions' in infoBefore).toBe(false);
    expect(() => initModelingKernelWasmSync(emptyWasm)).toThrow(
      /missing required modeling-kernel ABI/,
    );
    expect(getLoadedModelingKernelTier()).toBe('poly');
    expect(client.info().protocol).toBe('FXM1');

    // Missing drawing/rpc-mesh capability on poly reports a structured error naming the feature.
    const mask = new Uint8Array([1, 0, 1, 0]);
    const iouRes = rustDrawingMaskIoU(mask, mask);
    expect(iouRes.ok).toBe(false);
    if (!iouRes.ok) {
      expect(iouRes.error.code).toBe('kernel-capability-unavailable');
      expect(iouRes.error.message).toMatch(/rpc-mesh|drawing|loadModelingKernel/);
    }

    // Upgrade cleanly to full and verify compiledFeatures and drawing RPCs succeed.
    await loadModelingKernel();
    expect(getLoadedModelingKernelTier()).toBe('full');
    const fullInfo = createModelingProtocolClient().info();
    expect(fullInfo.compiledFeatures).toContain('full');
    expect(fullInfo.compiledFeatures).toContain('drawing');
    expect(fullInfo.compiledFeatures).toContain('quad');
    const fullIou = rustDrawingMaskIoU(mask, mask).unwrap();
    expect(fullIou.ok).toBe(true);
    if (fullIou.ok) expect(fullIou.value.iou).toBe(1);
    unloadModelingKernelWasm();
  });

  it('classifies partial custom feature builds as partial rather than full', () => {
    const encoder = new TextEncoder();
    const payload = encoder.encode(
      JSON.stringify({
        protocol: 'FXM1',
        version: 1,
        features: 1,
        compiledFeatures: ['runtime-poly', 'rpc-mesh', 'bake'],
        liveHandles: 0,
        parallel: false,
        rpcRoutes: ['rpc.bake.', 'rpc.bvh_draw.'],
      }),
    );
    const memory = new WebAssembly.Memory({ initial: 1 });
    new Uint8Array(memory.buffer, 1024, payload.byteLength).set(payload);
    const fakePartialExports = {
      memory,
      mk_mesh_bake_maps: () => 0,
      mk_scratch_ensure: () => 64,
      mk_protocol_invoke: () => 0,
      mk_last_blob_ptr: () => 1024,
      mk_last_blob_len: () => payload.byteLength,
    };
    expect(detectModelingKernelWasmTier(fakePartialExports as never)).toBe('partial');
  });
});
