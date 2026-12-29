import { describe, expect, it } from 'vitest';
import type { ForgeaxNativeCAbiHost } from '../abi.generated.js';
import { FORGEAX_NATIVE_ABI_HASH, FORGEAX_NATIVE_ABI_VERSION } from '../abi-meta.generated.js';
import { createCabiNativeAddon, FORGEAX_NATIVE_HANDLE } from '../cabi-addon.js';

function createMockCAbiHost() {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  let nextHandle = 100n;
  const host: ForgeaxNativeCAbiHost = {
    abiVersion: FORGEAX_NATIVE_ABI_VERSION,
    abiHash: FORGEAX_NATIVE_ABI_HASH,
    runtimeVersion: () => 'forgeax-native-runtime/test',
    nagaCallJson: () => '{}',
    runtimeFeaturesJson: () => '{"render":true,"ui":true,"canvas2d":true}',
    kernelCreate: (maxInFlight, winJson) => {
      calls.push({ name: 'kernelCreate', args: [maxInFlight, winJson] });
      return ++nextHandle;
    },
    kernelDispose: (h) => calls.push({ name: 'kernelDispose', args: [h] }),
    kernelStatsJson: () => JSON.stringify({ adapterName: 'MockGPU', backendName: 'Metal' }),
    kernelArmRhiCapture: (k, optsJson) => {
      calls.push({ name: 'kernelArmRhiCapture', args: [k, optsJson] });
      return 7n;
    },
    kernelTakeRhiCapture: (k, cid) => {
      calls.push({ name: 'kernelTakeRhiCapture', args: [k, cid] });
      return new Uint8Array([0x52, 0x48, 0x49, 0x54, 0x41, 0x50, 0x45]);
    },
    rhiReplayOpen: (tapeBytes) => {
      calls.push({ name: 'rhiReplayOpen', args: [tapeBytes.byteLength] });
      return 19n;
    },
    rhiReplayInfoJson: (sess) => {
      calls.push({ name: 'rhiReplayInfoJson', args: [sess] });
      return JSON.stringify({ generation: 1, adapterName: 'MockGPU', adapterBackend: 'metal' });
    },
    rhiReplayReadResources: (sess, reqJson) => {
      calls.push({ name: 'rhiReplayReadResources', args: [sess, reqJson] });
      return new Uint8Array([2, 0, 0, 0, 0x5b, 0x5d]);
    },
    rhiReplayTimeFrame: (sess, optsJson) => {
      calls.push({ name: 'rhiReplayTimeFrame', args: [sess, optsJson] });
      return new Uint8Array(8);
    },
    rhiReplayClose: (sess) => {
      calls.push({ name: 'rhiReplayClose', args: [sess] });
    },
    physicsCreateWorld: (dim, configJson) => {
      calls.push({ name: 'physicsCreateWorld', args: [dim, configJson] });
      return ++nextHandle;
    },
    physicsDisposeWorld: (world) => {
      calls.push({ name: 'physicsDisposeWorld', args: [world] });
    },
    physicsExecBatchFxp1: (world, cmdBytes) => {
      calls.push({ name: 'physicsExecBatchFxp1', args: [world, cmdBytes.byteLength] });
      return new Uint8Array(32);
    },
    physicsQueryFxp1: (world, queryBytes) => {
      calls.push({ name: 'physicsQueryFxp1', args: [world, queryBytes.byteLength] });
      return new Uint8Array(16);
    },
    physicsSnapshot: (world) => {
      calls.push({ name: 'physicsSnapshot', args: [world] });
      return new Uint8Array([1, 2, 3, 4]);
    },
    physicsRestore: (world, bytes) => {
      calls.push({ name: 'physicsRestore', args: [world, bytes.byteLength] });
      return true;
    },
    physicsCapabilitiesJson: (world) => {
      calls.push({ name: 'physicsCapabilitiesJson', args: [world] });
      return JSON.stringify({ backend: 'native-rust', dim: 3 });
    },
    kernelReadbackPoolTexture: () => {
      const buf = new Uint8Array(8 + 4);
      const dv = new DataView(buf.buffer);
      dv.setUint32(0, 1, true);
      dv.setUint32(4, 1, true);
      buf.set([10, 20, 30, 255], 8);
      return buf;
    },
    kernelReadbackTicket: () => {
      const fmt = new TextEncoder().encode('rgba8unorm');
      const buf = new Uint8Array(12 + fmt.byteLength + 4);
      const dv = new DataView(buf.buffer);
      dv.setUint32(0, 1, true);
      dv.setUint32(4, 1, true);
      dv.setUint32(8, fmt.byteLength, true);
      buf.set(fmt, 12);
      buf.set([1, 2, 3, 4], 12 + fmt.byteLength);
      return buf;
    },
    canvas2dCreate: (w, h) => {
      calls.push({ name: 'canvas2dCreate', args: [w, h] });
      return ++nextHandle;
    },
    canvas2dDispose: (c) => calls.push({ name: 'canvas2dDispose', args: [c] }),
    canvas2dFlushCommands: (c, bytes) => {
      const opCount = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
        5,
        true,
      );
      calls.push({ name: 'canvas2dFlushCommands', args: [c, opCount, bytes.byteLength] });
      return BigInt(opCount);
    },
    canvas2dMeasureText: (c, text) => {
      calls.push({ name: 'canvas2dMeasureText', args: [c, text] });
      return text.length * 8;
    },
    canvas2dGetImageData: () => new Uint8Array([51, 170, 238, 255]),
    canvas2dPutImageData: () => {},
    canvas2dEncodePngDataUrl: () => 'data:image/png;base64,AA==',
    canvas2dUploadToKernel: (c, k, texId, rev, lastRev) => {
      calls.push({ name: 'canvas2dUploadToKernel', args: [c, k, texId, rev, lastRev] });
      return lastRev + 1n;
    },
    uiCreate: (html, w, h) => {
      calls.push({ name: 'uiCreate', args: [html, w, h] });
      return ++nextHandle;
    },
    uiDispose: (d) => calls.push({ name: 'uiDispose', args: [d] }),
    uiApplyMutations: (d, bytes) => {
      const opCount = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
        5,
        true,
      );
      calls.push({ name: 'uiApplyMutations', args: [d, opCount] });
      return opCount;
    },
    uiQueryJson: (d, op, argsJson) => {
      calls.push({ name: 'uiQueryJson', args: [d, op, argsJson] });
      if (op === 'root') return '"1"';
      if (op === 'query') return '["2","3"]';
      if (op === 'text_content') return '"hello"';
      if (op === 'show_modal') return 'true';
      if (op === 'active_modal') return '"42"';
      return 'null';
    },
    uiPaintRgba: () => new Uint8Array(16),
    uiPaintIntoKernel: (d, k, texId, rev, backdrop) => {
      calls.push({ name: 'uiPaintIntoKernel', args: [d, k, texId, rev, backdrop] });
      return true;
    },
    uiPaintProfileJson: () => JSON.stringify({ resolveUs: 10, paintSceneUs: 20 }),
    codecDecodeImageRgba: () => {
      const buf = new Uint8Array(8 + 4);
      const dv = new DataView(buf.buffer);
      dv.setUint32(0, 1, true);
      dv.setUint32(4, 1, true);
      buf.set([255, 0, 128, 255], 8);
      return buf;
    },
    codecTranscodeKtx2Sync: () => {
      const meta = new TextEncoder().encode(
        JSON.stringify({
          format: 'astc-4x4-unorm',
          width: 4,
          height: 4,
          isSrgb: false,
          hasAlpha: true,
          levels: [{ level: 0, width: 4, height: 4, byteOffset: 0, byteLength: 16 }],
        }),
      );
      const out = new Uint8Array(4 + meta.byteLength + 16);
      new DataView(out.buffer).setUint32(0, meta.byteLength, true);
      out.set(meta, 4);
      return out;
    },
    codecUnpackNativeKtx2Sync: () => new Uint8Array(),
    codecZstdDecompressSync: () => new Uint8Array(),
    codecDecodeMeshoptSync: () => new Uint8Array(),
    codecDecodeDracoSync: () => new Uint8Array(),
    extLoadLibrary: () => '',
    extListJson: () => '[]',
    extHas: () => false,
    extInvoke: () => new Uint8Array(),
    extUnregister: () => false,
    videoOpen: () => ++nextHandle,
    videoPoll: () => {
      const out = new Uint8Array(16 + 4);
      const dv = new DataView(out.buffer);
      dv.setFloat64(0, 33.3, true);
      dv.setUint32(8, 1, true);
      dv.setUint32(12, 1, true);
      out.set([9, 8, 7, 255], 16);
      return out;
    },
    videoClose: () => {},
    ioReadAsset: () => new Uint8Array(),
    ioAssetExists: () => false,
    ioReadData: () => new Uint8Array(),
    ioWriteDataAtomic: () => {},
    ioDeleteData: () => false,
    ioListDataJson: () => '[]',
    ioGzipCompress: (b) => b,
    ioGzipDecompress: (b) => b,
  };
  return { host, calls };
}

describe('createCabiNativeAddon', () => {
  it('preserves queued frame identity, exact byte windows, polls and execution errors', () => {
    const { host } = createMockCAbiHost();
    const seen: unknown[][] = [];
    const addon = createCabiNativeAddon({
      ...host,
      kernelEnqueueFrame: (_, frame, width, height, culls, commands, uniforms, delta) => {
        seen.push([frame, width, height, [...culls], [...commands], [...uniforms], [...delta]]);
      },
      kernelFinishFrameJson: (_, wait) => {
        if (!wait) return '';
        if (seen.length !== 1) throw new Error('plan rejected');
        return JSON.stringify({ frameId: 13, pendingPipelineCount: 2, submittedDrawCount: 7 });
      },
    });
    const kernel = new addon.NativeRenderKernelHandle(2, null);
    const bytes = new Uint8Array([0, 2, 4, 6, 8]);
    const enqueue = () =>
      kernel.enqueueFrame(
        13,
        320,
        180,
        bytes.subarray(1, 3),
        new Uint32Array([1, 0x04030201, 5]).subarray(1, 2),
        bytes.subarray(3, 4),
        bytes.subarray(1, 4),
      );
    enqueue();
    expect(seen).toEqual([[13n, 320, 180, [2, 4], [1, 2, 3, 4], [6], [2, 4, 6]]]);
    expect(kernel.finishFrame(false)).toBeUndefined();
    expect(kernel.finishFrame(true)).toEqual({
      frameId: 13,
      pendingPipelineCount: 2,
      submittedDrawCount: 7,
    });
    enqueue();
    expect(() => kernel.finishFrame(true)).toThrow('plan rejected');
    kernel.dispose();
  });

  it('reports a missing native vertex override instead of acknowledging a no-op', () => {
    const { host } = createMockCAbiHost();
    const addon = createCabiNativeAddon(host);
    const kernel = new addon.NativeRenderKernelHandle(2, null);
    try {
      expect(() => kernel.setMeshExternalVertexBuffer(17, 42)).toThrow(
        'missing required capability: kernelSetMeshExternalVertexBuffer',
      );
    } finally {
      kernel.dispose();
    }
  });

  it('batches Canvas2D draw ops into a single FXC2 flush before readback or upload', () => {
    const { host, calls } = createMockCAbiHost();
    const addon = createCabiNativeAddon(host);
    const kernel = new addon.NativeRenderKernelHandle(2, null);
    const canvas = new addon.NativeCanvas2D(64, 64);

    canvas.save();
    canvas.setFillColor('#33aaee');
    canvas.fillRect(0, 0, 64, 64);
    canvas.restore();

    // Zero C-ABI flush calls before readback!
    expect(calls.filter((c) => c.name === 'canvas2dFlushCommands')).toHaveLength(0);

    const width = canvas.measureText('hi');
    expect(width).toBe(16);

    const flushes = calls.filter((c) => c.name === 'canvas2dFlushCommands');
    expect(flushes).toHaveLength(1);
    expect(flushes[0]?.args[1]).toBe(4); // 4 ops coalesced into 1 crossing

    const uploadedRev = canvas.uploadToKernel(kernel, 7, 1, 0);
    expect(uploadedRev).toBe(1);
    const uploadCall = calls.find((c) => c.name === 'canvas2dUploadToKernel');
    expect(uploadCall?.args[0]).toBe(canvas[FORGEAX_NATIVE_HANDLE]);
    expect(uploadCall?.args[1]).toBe(kernel[FORGEAX_NATIVE_HANDLE]);

    canvas.dispose();
    kernel.dispose();
  });

  it('batches UiDocument mutations into a single FXU1 flush before query or paint', () => {
    const { host, calls } = createMockCAbiHost();
    const addon = createCabiNativeAddon(host);
    const kernel = new addon.NativeRenderKernelHandle(2, null);
    const doc = addon.NativeUiDocument.with_resources(
      '<div id="a"></div>',
      800,
      600,
      1,
      new Uint8Array(),
    );

    doc.set_viewport(1280, 720, 2);
    doc.set_text_content(2n, '60 FPS');
    doc.set_style(2n, 'color', '#fff');

    expect(calls.filter((c) => c.name === 'uiApplyMutations')).toHaveLength(0);
    expect(doc.text_content(2n)).toBe('hello');

    const flushes = calls.filter((c) => c.name === 'uiApplyMutations');
    expect(flushes).toHaveLength(1);
    expect(flushes[0]?.args[1]).toBe(3);

    expect(doc.show_modal(42n)).toBe(true);
    expect(doc.active_modal()).toBe(42n);

    expect(doc.paint_into_kernel(kernel, 9, 2, true)).toBe(true);
    doc.free();
    kernel.dispose();
  });

  it('decodes binary readback, image, KTX2, and video payloads', async () => {
    const { host } = createMockCAbiHost();
    const addon = createCabiNativeAddon(host);
    const kernel = new addon.NativeRenderKernelHandle(2, null);

    const pool = kernel.readbackPoolTexture(0);
    expect(pool.width).toBe(1);
    expect(Array.from(pool.pixels)).toEqual([10, 20, 30, 255]);

    const ticket = kernel.readbackTicket(1);
    expect(ticket.format).toBe('rgba8unorm');
    expect(ticket.pixels.byteOffset).toBe(0);
    expect(Array.from(ticket.pixels)).toEqual([1, 2, 3, 4]);
    // Ensure Uint16Array / Float32Array views succeed even for odd-length format strings like "rgba16float"
    const u16 = new Uint16Array(ticket.pixels.buffer, ticket.pixels.byteOffset, 2);
    expect(u16.length).toBe(2);

    const img = addon.decodeImageRgba(new Uint8Array([1, 2, 3]));
    expect(img.width).toBe(1);
    expect(Array.from(img.data)).toEqual([255, 0, 128, 255]);

    const ktx = await addon.transcodeKtx2NativeAsync(new Uint8Array([0]), 'astc-4x4-unorm');
    expect(ktx.format).toBe('astc-4x4-unorm');
    expect(ktx.data.byteLength).toBe(16);

    const video = new addon.NativeVideoDecoder('intro.mp4', false);
    const frame = video.poll(33.3);
    expect(frame?.width).toBe(1);
    expect(frame?.timeMs).toBeCloseTo(33.3);
    video.close();
    kernel.dispose();
  });

  it('snapshots source pixels when drawImageCanvas blits a canvas onto itself', () => {
    const { host, calls } = createMockCAbiHost();
    const addon = createCabiNativeAddon(host);
    const canvas = new addon.NativeCanvas2D(4, 4);
    canvas.fillRect(0, 0, 2, 2);
    // Self-blit must flush + getImageData + drawImageRgba instead of emitting self-handle recursion.
    canvas.drawImageCanvas(canvas, 0, 0, 2, 2, 2, 2, 2, 2);
    canvas.flush();
    const flushes = calls.filter((c) => c.name === 'canvas2dFlushCommands');
    expect(flushes.length).toBeGreaterThanOrEqual(2);
    canvas.dispose();
  });

  it('flushes destination batch immediately on cross-canvas drawImageCanvas before source disposal', () => {
    const { host, calls } = createMockCAbiHost();
    let nextHandle = 100n;
    const liveHandles = new Set<bigint>();
    const trackedHost = {
      ...host,
      canvas2dCreate: (w: number, h: number) => {
        const hdl = nextHandle++;
        liveHandles.add(hdl);
        calls.push({ name: 'canvas2dCreate', args: [w, h, hdl] });
        return hdl;
      },
      canvas2dDispose: (c: bigint) => {
        liveHandles.delete(c);
        calls.push({ name: 'canvas2dDispose', args: [c] });
      },
      canvas2dFlushCommands: (c: bigint, bytes: Uint8Array) => {
        if (!liveHandles.has(c)) throw new Error(`stale dst ${c}`);
        calls.push({ name: 'canvas2dFlushCommands', args: [c, bytes.byteLength] });
        return 1n;
      },
    };
    const addon = createCabiNativeAddon(trackedHost);
    const src = new addon.NativeCanvas2D(4, 4);
    const dst = new addon.NativeCanvas2D(4, 4);
    src.fillRect(0, 0, 4, 4);
    dst.drawImageCanvas(src, 0, 0, 4, 4, 0, 0, 4, 4);

    // Destination must already have flushed while src is alive, before src is disposed/GC'd.
    const dstFlushesBeforeDispose = calls.filter(
      (c) => c.name === 'canvas2dFlushCommands' && c.args[0] === dst[FORGEAX_NATIVE_HANDLE],
    );
    expect(dstFlushesBeforeDispose).toHaveLength(1);

    src.dispose();
    // Subsequent readback on dst has zero deferred references to disposed src handle.
    dst.getImageData(0, 0, 4, 4);
    const dstFlushesAfterDispose = calls.filter(
      (c) => c.name === 'canvas2dFlushCommands' && c.args[0] === dst[FORGEAX_NATIVE_HANDLE],
    );
    expect(dstFlushesAfterDispose).toHaveLength(1);
    dst.dispose();
  });

  it('returns physical drawable dimensions from windowSize() using NativeWindowFacts width/height', () => {
    const { host } = createMockCAbiHost();
    const addon = createCabiNativeAddon({
      ...host,
      kernelWindowFactsJson: () =>
        JSON.stringify({ width: 2772, height: 1272, scaleFactor: 3.5, visible: true }),
    });
    const kernel = new addon.NativeRenderKernelHandle(2, null);
    expect(kernel.windowSize()).toEqual([2772, 1272]);
    kernel.dispose();
  });

  it('caches windowFacts()/windowSize() across benign redraw/input events and invalidates on resize/scale/mutation', () => {
    const { host } = createMockCAbiHost();
    let factsCalls = 0;
    let currentFacts = { width: 0, height: 0, scaleFactor: 3.5, visible: true };
    const encodeSingleEventBatch = (opcode: number): Uint8Array => {
      const buf = new Uint8Array(14);
      buf.set([0x46, 0x58, 0x45, 0x31], 0); // FXE1
      buf[4] = 1; // version
      new DataView(buf.buffer).setUint32(5, 1, true); // count = 1
      buf[9] = opcode;
      new DataView(buf.buffer).setUint32(10, 0, true); // empty field mask
      return buf;
    };
    let nextBatch = encodeSingleEventBatch(4); // 'redraw'

    const addon = createCabiNativeAddon({
      ...host,
      kernelWindowFactsJson: () => {
        factsCalls += 1;
        return JSON.stringify(currentFacts);
      },
      kernelPollWindowEvents: () => nextBatch,
      kernelResizeWindow: () => {},
      kernelSetWindowFullscreen: () => true,
    });
    const kernel = new addon.NativeRenderKernelHandle(2, null);

    // Pre-attach 0x0 dimensions must never be cached.
    expect(kernel.windowSize()).toEqual([0, 0]);
    expect(kernel.windowSize()).toEqual([0, 0]);
    expect(factsCalls).toBe(2);

    // Valid nonzero visible dimensions are cached across benign redraw & pointer events.
    currentFacts = { width: 2772, height: 1272, scaleFactor: 3.5, visible: true };
    expect(kernel.windowSize()).toEqual([2772, 1272]);
    expect(kernel.windowFacts()).toEqual(currentFacts);
    kernel.pollWindowEvents(); // redraw (opcode 4)
    nextBatch = encodeSingleEventBatch(9); // pointer-move (opcode 9)
    kernel.pollWindowEvents();
    expect(kernel.windowSize()).toEqual([2772, 1272]);
    expect(factsCalls).toBe(3);

    // 'resized' (opcode 2) immediately invalidates cached facts.
    currentFacts = { width: 1272, height: 2772, scaleFactor: 3.5, visible: true };
    nextBatch = encodeSingleEventBatch(2);
    kernel.pollWindowEvents();
    expect(kernel.windowSize()).toEqual([1272, 2772]);
    expect(factsCalls).toBe(4);

    // Explicit resizeWindow() and setWindowFullscreen() also invalidate.
    currentFacts = { width: 1920, height: 1080, scaleFactor: 2.0, visible: true };
    kernel.resizeWindow(1920, 1080);
    expect(kernel.windowSize()).toEqual([1920, 1080]);
    expect(factsCalls).toBe(5);

    kernel.setWindowFullscreen(true);
    expect(kernel.windowFacts()).toEqual(currentFacts);
    expect(factsCalls).toBe(6);

    kernel.dispose();
  });

  it('flushes immediately and drops superseded draws when Canvas2D shrinks or resets to 0x0', () => {
    const { host, calls } = createMockCAbiHost();
    const addon = createCabiNativeAddon(host);
    const canvas = new addon.NativeCanvas2D(512, 512);
    // Growing or drawing stays batched until read/flush.
    canvas.fillRect(0, 0, 512, 512);
    expect(calls.filter((c) => c.name === 'canvas2dFlushCommands')).toHaveLength(0);

    // Shrinking via standard `canvas.width = 0` release idiom must flush immediately
    // with only the compact resize command (discarding superseded pre-resize draws).
    canvas.resize(0, 0);
    const flushes = calls.filter((c) => c.name === 'canvas2dFlushCommands');
    expect(flushes).toHaveLength(1);
    expect(canvas.width).toBe(1);
    expect(canvas.height).toBe(1);
    canvas.dispose();
  });

  it('sends UiDocument resource_response over binary uiResourceResponse C-ABI after flushing mutations', () => {
    const { host, calls } = createMockCAbiHost();
    const binaryCalls: Array<{ doc: bigint; id: number; bytes: number[] }> = [];
    const addon = createCabiNativeAddon({
      ...host,
      uiResourceResponse: (doc, id, bytes) => {
        binaryCalls.push({ doc, id, bytes: Array.from(bytes) });
      },
    });
    const doc = addon.NativeUiDocument.with_resources('<div></div>', 800, 600, 1, new Uint8Array());
    doc.set_text_content(2n, 'pending');
    const payload = new Uint8Array([0x4f, 0x54, 0x54, 0x4f, 0x00, 0x01]);
    doc.resource_response(7, payload);

    expect(calls.filter((c) => c.name === 'uiApplyMutations')).toHaveLength(1);
    expect(calls.filter((c) => c.name === 'uiQueryJson')).toHaveLength(0);
    expect(binaryCalls).toEqual([
      {
        doc: doc[FORGEAX_NATIVE_HANDLE],
        id: 7,
        bytes: [0x4f, 0x54, 0x54, 0x4f, 0x00, 0x01],
      },
    ]);
    doc.free();
  });

  it('decodes images asynchronously via codecDecodeImageRgbaAsync when available and falls back to sync', async () => {
    const makeFramedRgba = (w: number, h: number, rgba: number[]) => {
      const out = new Uint8Array(8 + rgba.length);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, w, true);
      dv.setUint32(4, h, true);
      out.set(rgba, 8);
      return out;
    };
    const { host } = createMockCAbiHost();
    let asyncCalls = 0;
    let syncCalls = 0;

    const asyncAddon = createCabiNativeAddon({
      ...host,
      codecDecodeImageRgba: () => {
        syncCalls++;
        return makeFramedRgba(1, 1, [1, 2, 3, 255]);
      },
      codecDecodeImageRgbaAsync: async () => {
        asyncCalls++;
        return makeFramedRgba(2, 1, [10, 20, 30, 255, 40, 50, 60, 255]);
      },
    });
    const asyncImg = await asyncAddon.decodeImageRgbaAsync(new Uint8Array([0x89, 0x50]));
    expect(asyncCalls).toBe(1);
    expect(syncCalls).toBe(0);
    expect(asyncImg.width).toBe(2);
    expect(asyncImg.height).toBe(1);
    expect(Array.from(asyncImg.data)).toEqual([10, 20, 30, 255, 40, 50, 60, 255]);

    const fallbackAddon = createCabiNativeAddon({
      ...host,
      codecDecodeImageRgba: () => {
        syncCalls++;
        return makeFramedRgba(1, 1, [7, 8, 9, 255]);
      },
    });
    const fallbackImg = await fallbackAddon.decodeImageRgbaAsync(new Uint8Array([0xff, 0xd8]));
    expect(syncCalls).toBe(1);
    expect(fallbackImg.width).toBe(1);
    expect(fallbackImg.height).toBe(1);
    expect(Array.from(fallbackImg.data)).toEqual([7, 8, 9, 255]);
  });

  it('batches UiDocument geometry over binary uiBatchGeometry and short-circuits unchanged Canvas2D uploadToKernel', () => {
    const { host, calls } = createMockCAbiHost();
    const batchIdsReceived: bigint[] = [];
    const addon = createCabiNativeAddon({
      ...host,
      uiBatchGeometry: (_doc, nodeIdsBytes) => {
        const dv = new DataView(
          nodeIdsBytes.buffer,
          nodeIdsBytes.byteOffset,
          nodeIdsBytes.byteLength,
        );
        const count = nodeIdsBytes.byteLength / 8;
        const out = new Float64Array(count * 14);
        for (let i = 0; i < count; i++) {
          const id = dv.getBigUint64(i * 8, true);
          batchIdsReceived.push(id);
          out[i * 14 + 2] = Number(id) * 10;
          out[i * 14 + 9] = Number(id) * 20;
        }
        return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
      },
    });
    const doc = addon.NativeUiDocument.with_resources('<div></div>', 800, 600, 1, new Uint8Array());
    doc.set_style(2n, 'width', '120px');
    if (!doc.batch_geometry) throw new Error('Expected doc.batch_geometry');
    const geo = doc.batch_geometry(new BigUint64Array([2n, 5n]));
    expect(calls.filter((c) => c.name === 'uiApplyMutations')).toHaveLength(1);
    expect(calls.filter((c) => c.name === 'uiQueryJson')).toHaveLength(0);
    expect(batchIdsReceived).toEqual([2n, 5n]);
    expect(geo.length).toBe(28);
    expect(geo[2]).toBe(20);
    expect(geo[14 + 9]).toBe(100);
    doc.free();

    const kernel = new addon.NativeRenderKernelHandle(2, null);
    const canvas = new addon.NativeCanvas2D(32, 32);
    canvas.fillRect(0, 0, 16, 16);
    const rev1 = canvas.uploadToKernel(kernel, 9, 1, 0);
    expect(rev1).toBe(1);
    // Repeated steady-state uploadToKernel with zero new draws must skip C-ABI crossing.
    expect(canvas.uploadToKernel(kernel, 9, 2, rev1)).toBe(1);
    expect(canvas.uploadToKernel(kernel, 9, 3, rev1)).toBe(1);
    expect(calls.filter((c) => c.name === 'canvas2dUploadToKernel')).toHaveLength(1);
    // After a real draw, uploadToKernel crosses C-ABI again.
    canvas.fillRect(1, 1, 4, 4);
    const rev2 = canvas.uploadToKernel(kernel, 9, 4, rev1);
    expect(rev2).toBe(2);
    expect(calls.filter((c) => c.name === 'canvas2dUploadToKernel')).toHaveLength(2);
    canvas.dispose();
    kernel.dispose();
  });

  it('routes all high-frequency UiDocument queries through zero-JSON typed C-ABI bindings (including unaligned byte views)', () => {
    const { host, calls } = createMockCAbiHost();
    let collectedIds: bigint[] = [];
    const makeUnaligned = (typed: Float64Array | BigUint64Array) => {
      const srcBytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
      const padded = new Uint8Array(srcBytes.byteLength + 3);
      padded.set(srcBytes, 3);
      return padded.subarray(3);
    };
    const addon = createCabiNativeAddon({
      ...host,
      uiBatchGeometry: (_doc, nodeIdsBytes) => {
        const dv = new DataView(
          nodeIdsBytes.buffer,
          nodeIdsBytes.byteOffset,
          nodeIdsBytes.byteLength,
        );
        const count = nodeIdsBytes.byteLength / 8;
        const out = new Float64Array(count * 14);
        for (let i = 0; i < count; i++) {
          const id = Number(dv.getBigUint64(i * 8, true));
          out.set(
            [1, 2, id * 10, id * 5, id * 12, id * 6, 0, 8, 9, id * 20, id * 10, 4, 1280, 720],
            i * 14,
          );
        }
        return makeUnaligned(out);
      },
      uiLayoutVersion: () => 17,
      uiRect: (_doc, id) => makeUnaligned(new Float64Array([Number(id), 24, 160, 48])),
      uiScrollMetrics: (_doc, id) =>
        makeUnaligned(new Float64Array([4, 8, Number(id) * 100, 320, 120, 90, 1, 2])),
      uiHit: (_doc, x, y) => BigInt(Math.round(x + y)),
      uiFocused: () => 99n,
      uiActiveModal: () => 77n,
      uiCanFocus: (_doc, id) => id === 99n,
      uiTouchPanAxes: (_doc, id) => Number(id) & 3,
      uiHasDetachedCandidates: () => true,
      uiCollectDetached: (_doc, retainedBytes) => {
        const dv = new DataView(
          retainedBytes.buffer,
          retainedBytes.byteOffset,
          retainedBytes.byteLength,
        );
        collectedIds = [];
        for (let i = 0; i < retainedBytes.byteLength / 8; i++) {
          collectedIds.push(dv.getBigUint64(i * 8, true));
        }
        return collectedIds.length;
      },
      uiQuerySelectorAll: (_doc, scope, selector) =>
        selector === '.hit'
          ? makeUnaligned(new BigUint64Array([scope + 1n, scope + 2n]))
          : new Uint8Array(0),
      uiMatchesSelector: (_doc, id, selector) => id === 9n && selector === '.hit',
      uiNeedsClockTick: () => false,
      uiNextAnimationWakeMs: () => Number.POSITIVE_INFINITY,
    } as ForgeaxNativeCAbiHost);

    const doc = addon.NativeUiDocument.with_resources(
      '<main></main>',
      1280,
      720,
      1,
      new Uint8Array(),
    );
    doc.set_style(9n, 'transform', 'translateX(10px)');
    expect(doc.layout_version()).toBe(17);
    expect(Array.from(doc.rect(9n))).toEqual([9, 24, 160, 48]);
    expect(Array.from(doc.scroll_metrics(3n))).toEqual([4, 8, 300, 320, 120, 90, 1, 2]);
    expect(Array.from(doc.resize_box_metrics(4n))).toEqual([1, 2, 40, 20, 48, 24, 0]);
    expect(Array.from(doc.element_layer_rect(4n))).toEqual([8, 9, 80, 40, 4, 1280, 720]);
    expect(doc.hit(30, 45)).toBe(75n);
    expect(doc.focused()).toBe(99n);
    expect(doc.active_modal()).toBe(77n);
    expect(doc.can_focus(99n)).toBe(true);
    expect(doc.can_focus(12n)).toBe(false);
    expect(doc.touch_pan_axes(7n)).toBe(3);
    expect(doc.has_detached_candidates()).toBe(true);
    expect(doc.collect_detached(new BigUint64Array([11n, 22n, 33n]))).toBe(3);
    expect(collectedIds).toEqual([11n, 22n, 33n]);
    expect(Array.from(doc.query(10n, '.hit'))).toEqual([11n, 12n]);
    expect(doc.matches(9n, '.hit')).toBe(true);
    expect(doc.matches(8n, '.hit')).toBe(false);
    expect(doc.needs_clock_tick()).toBe(false);
    expect(doc.next_animation_wake_ms()).toBe(Number.POSITIVE_INFINITY);

    // Every single one of those 14 operations must bypass uiQueryJson completely!
    expect(calls.filter((c) => c.name === 'uiApplyMutations')).toHaveLength(1);
    expect(calls.filter((c) => c.name === 'uiQueryJson')).toHaveLength(0);
    doc.free();
  });

  it('rejects ABI hash mismatch cleanly', () => {
    const { host } = createMockCAbiHost();
    expect(() =>
      createCabiNativeAddon({
        ...host,
        abiHash: 0xdeadbeefn,
      }),
    ).toThrow(/ABI mismatch/);
  });

  it('forwards deadlock-free two-phase RHI capture calls', () => {
    const { host, calls } = createMockCAbiHost();
    const addon = createCabiNativeAddon(host);
    const kernel = new addon.NativeRenderKernelHandle(2, null);
    const cid = kernel.armRhiCapture('{"frames":1}');
    expect(cid).toBe(7);
    const bytes = kernel.takeRhiCapture(cid);
    expect(new TextDecoder().decode(bytes)).toBe('RHITAPE');
    expect(calls.some((c) => c.name === 'kernelArmRhiCapture')).toBe(true);
    expect(calls.some((c) => c.name === 'kernelTakeRhiCapture')).toBe(true);
    kernel.dispose();
  });

  it('forwards native .rhitape v7 replay session lifecycle calls over C-ABI', () => {
    const { host, calls } = createMockCAbiHost();
    const addon = createCabiNativeAddon(host);
    const sess = addon.rhiReplayOpen(new Uint8Array([1, 2, 3, 4]));
    expect(sess).toBe(19);
    expect(JSON.parse(addon.rhiReplayInfoJson(sess)).adapterBackend).toBe('metal');
    expect(addon.rhiReplayReadResources(sess, '[]').byteLength).toBe(6);
    expect(addon.rhiReplayTimeFrame(sess, '{}').byteLength).toBe(8);
    addon.rhiReplayClose(sess);
    expect(calls.filter((c) => c.name.startsWith('rhiReplay')).map((c) => c.name)).toEqual([
      'rhiReplayOpen',
      'rhiReplayInfoJson',
      'rhiReplayReadResources',
      'rhiReplayTimeFrame',
      'rhiReplayClose',
    ]);
  });

  it('forwards optional GPU pass timing C-ABI hooks and degrades cleanly when absent', () => {
    const { host, calls } = createMockCAbiHost();
    const addonFallback = createCabiNativeAddon(host);
    const kFallback = new addonFallback.NativeRenderKernelHandle(2, null);
    expect(kFallback.enablePassTiming(64, 4)).toBe(false);
    expect(kFallback.takePassTimingJson()).toBe('');
    kFallback.setPassLabels(['', 'main']);
    kFallback.dispose();

    const sampleJson = JSON.stringify({
      schemaVersion: '1.0',
      frameId: 1,
      executedPassCount: 1,
      measuredPassCount: 1,
    });
    const addon = createCabiNativeAddon({
      ...host,
      kernelSetPassLabels: (k, json) => {
        calls.push({ name: 'kernelSetPassLabels', args: [k, json] });
      },
      kernelEnablePassTiming: (k, maxPasses, maxFrames) => {
        calls.push({ name: 'kernelEnablePassTiming', args: [k, maxPasses, maxFrames] });
        return true;
      },
      kernelTakePassTimingJson: (k) => {
        calls.push({ name: 'kernelTakePassTimingJson', args: [k] });
        return sampleJson;
      },
    });
    const k = new addon.NativeRenderKernelHandle(2, null);
    k.setPassLabels(['', 'shadow-clear', 'forward-main']);
    expect(k.enablePassTiming(128, 4)).toBe(true);
    expect(k.takePassTimingJson()).toBe(sampleJson);
    expect(calls.find((c) => c.name === 'kernelSetPassLabels')?.args[1]).toBe(
      '["","shadow-clear","forward-main"]',
    );
    expect(calls.find((c) => c.name === 'kernelEnablePassTiming')?.args.slice(1)).toEqual([128, 4]);
    k.dispose();
  });

  it('fast-paths empty resource_requests, resource_errors, and boolean is_compositor_active after flushing mutations', () => {
    const { host, calls } = createMockCAbiHost();
    let reqJson = '[]';
    let errJson = '[]';
    let compJson = 'true';
    const addon = createCabiNativeAddon({
      ...host,
      uiQueryJson: (d, op, argsJson) => {
        calls.push({ name: 'uiQueryJson', args: [d, op, argsJson] });
        if (op === 'resource_requests') return reqJson;
        if (op === 'resource_errors') return errJson;
        if (op === 'is_compositor_active') return compJson;
        return 'null';
      },
    });
    const doc = new addon.NativeUiDocument('<div/>', 320, 240, 1, new Uint8Array(0));
    doc.set_style(1n, 'opacity', '1', '');
    const reqEmpty = doc.resource_requests();
    const errEmpty = doc.resource_errors();
    expect(reqEmpty).toBeInstanceOf(Uint32Array);
    expect(reqEmpty.length).toBe(0);
    expect(errEmpty).toEqual([]);
    expect(doc.is_compositor_active?.()).toBe(true);
    const flushIdx = calls.findIndex((c) => c.name === 'uiApplyMutations');
    const queryIdx = calls.findIndex((c) => c.name === 'uiQueryJson');
    expect(flushIdx).toBeGreaterThanOrEqual(0);
    expect(flushIdx).toBeLessThan(queryIdx);

    reqJson = '[7, 9]';
    errJson = '["https://example.com/a.png","404"]';
    compJson = 'false';
    const reqNonEmpty = doc.resource_requests();
    const errNonEmpty = doc.resource_errors();
    expect(Array.from(reqNonEmpty)).toEqual([7, 9]);
    expect(errNonEmpty).toEqual(['https://example.com/a.png', '404']);
    expect(doc.is_compositor_active?.()).toBe(false);
    // Returned arrays remain independently owned.
    errEmpty.push('mutated');
    expect(doc.resource_errors()).toEqual(['https://example.com/a.png', '404']);
    doc.free();
  });
});
