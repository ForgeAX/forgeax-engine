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
    runtimeFeaturesJson: () => '{"render":true,"ui":true,"canvas2d":true}',
    kernelCreate: (maxInFlight, winJson) => {
      calls.push({ name: 'kernelCreate', args: [maxInFlight, winJson] });
      return ++nextHandle;
    },
    kernelDispose: (h) => calls.push({ name: 'kernelDispose', args: [h] }),
    kernelStatsJson: () => JSON.stringify({ adapterName: 'MockGPU', backendName: 'Metal' }),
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

  it('rejects ABI hash mismatch cleanly', () => {
    const { host } = createMockCAbiHost();
    expect(() =>
      createCabiNativeAddon({
        ...host,
        abiHash: 0xdeadbeefn,
      }),
    ).toThrow(/ABI mismatch/);
  });
});
