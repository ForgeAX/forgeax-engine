import { describe, expect, it } from 'vitest';
import { cloneOwnedPublicationAsset } from '../clone-asset';
import {
  type RenderPublicationMessage,
  renderPublicationAssetTransfers,
  renderPublicationSendTransfers,
} from '../record';

describe('cloneOwnedPublicationAsset', () => {
  it('tightly slices adjacent views into a shared bundle ArrayBuffer while keeping alignment, sharing, and isolation', () => {
    const sharedBundle = new ArrayBuffer(1024 * 1024);
    const sourceFloat = new Float32Array(sharedBundle, 4096 + 12, 4);
    sourceFloat.set([1.5, -2.25, 3.75, 4.0]);
    const sourceBytes = new Uint8Array(sharedBundle, 4096 + 28, 3);
    sourceBytes.set([11, 22, 33]);

    const cloned = cloneOwnedPublicationAsset({
      kind: 'mesh',
      positions: sourceFloat,
      extraBytes: sourceBytes,
    });

    expect(cloned.positions.buffer).not.toBe(sharedBundle);
    expect(cloned.positions.buffer).toBe(cloned.extraBytes.buffer);
    expect(cloned.positions.buffer.byteLength).toBeLessThan(64);
    expect(cloned.positions.byteOffset % 4).toBe(0);
    expect([...cloned.positions]).toEqual([1.5, -2.25, 3.75, 4.0]);
    expect([...cloned.extraBytes]).toEqual([11, 22, 33]);

    sourceFloat[0] = 999;
    sourceBytes[0] = 255;
    expect(cloned.positions[0]).toBe(1.5);
    expect(cloned.extraBytes[0]).toBe(11);
  });

  it('splits sparse views separated by a large gap in one bundle buffer instead of copying the gap', () => {
    const giantBundle = new ArrayBuffer(4 * 1024 * 1024);
    const head = new Float32Array(giantBundle, 64, 4);
    head.set([1, 2, 3, 4]);
    const tail = new Uint16Array(giantBundle, 3 * 1024 * 1024 + 10, 3);
    tail.set([7, 8, 9]);

    const cloned = cloneOwnedPublicationAsset({ head, tail });

    expect(cloned.head.buffer).not.toBe(giantBundle);
    expect(cloned.tail.buffer).not.toBe(giantBundle);
    expect(cloned.head.buffer).not.toBe(cloned.tail.buffer);
    expect(cloned.head.buffer.byteLength).toBeLessThan(64);
    expect(cloned.tail.buffer.byteLength).toBeLessThan(64);
    expect(cloned.head.byteOffset % 4).toBe(0);
    expect(cloned.tail.byteOffset % 2).toBe(0);
    expect([...cloned.head]).toEqual([1, 2, 3, 4]);
    expect([...cloned.tail]).toEqual([7, 8, 9]);
  });

  it('preserves intra-asset sharing on tightly packed buffers alongside sliced shared bundle buffers', () => {
    const sharedBundle = new ArrayBuffer(256 * 1024);
    const slicedIndices = new Uint16Array(sharedBundle, 65536 + 2, 3);
    slicedIndices.set([0, 1, 2]);

    const packedBuffer = new ArrayBuffer(24);
    const packedPos = new Float32Array(packedBuffer, 0, 3);
    const packedNorm = new Float32Array(packedBuffer, 12, 3);
    packedPos.set([1, 2, 3]);
    packedNorm.set([0, 1, 0]);

    const cloned = cloneOwnedPublicationAsset({
      indices: slicedIndices,
      positions: packedPos,
      normals: packedNorm,
    });

    expect(cloned.indices.buffer.byteLength).toBeLessThan(32);
    expect(cloned.positions.buffer).toBe(cloned.normals.buffer);
    expect(cloned.positions.buffer).not.toBe(packedBuffer);
    expect(cloned.positions.buffer.byteLength).toBe(24);
    expect([...cloned.indices]).toEqual([0, 1, 2]);
    expect([...cloned.positions]).toEqual([1, 2, 3]);
    expect([...cloned.normals]).toEqual([0, 1, 0]);
  });

  it('handles 8-byte aligned Float64Array, DataView, multiple empty views, and fast-path tight buffers cleanly', () => {
    const bigBundle = new ArrayBuffer(128 * 1024);
    const doubles = new Float64Array(bigBundle, 8192 + 8, 2);
    doubles.set([Math.PI, Math.E]);
    const dv = new DataView(bigBundle, 8192 + 24, 4);
    dv.setUint32(0, 0xdeadbeef, true);
    const emptyA = new Float32Array(bigBundle, 1024, 0);
    const emptyB = new Float32Array(bigBundle, 65536, 0);

    const cloned = cloneOwnedPublicationAsset({ doubles, dv, emptyA, emptyB });
    expect(cloned.doubles.buffer).toBe(cloned.dv.buffer);
    expect(cloned.doubles.buffer.byteLength).toBe(20);
    expect(cloned.doubles.byteOffset % 8).toBe(0);
    expect([...cloned.doubles]).toEqual([Math.PI, Math.E]);
    expect(cloned.dv.getUint32(0, true)).toBe(0xdeadbeef);
    expect(cloned.emptyA.byteLength).toBe(0);
    expect(cloned.emptyA.buffer.byteLength).toBe(0);
    expect(cloned.emptyB.byteLength).toBe(0);
    expect(cloned.emptyB.buffer.byteLength).toBe(0);

    // Fast path: no sliced views -> exact isolated clone via native structuredClone.
    const tight = new Float32Array([10, 20, 30]);
    const clonedTight = cloneOwnedPublicationAsset({ tight });
    expect(clonedTight.tight.buffer).not.toBe(tight.buffer);
    expect([...clonedTight.tight]).toEqual([10, 20, 30]);
  });

  it('retains full ArrayBuffer when both a raw ArrayBuffer and a sub-view are referenced', () => {
    const raw = new ArrayBuffer(1024);
    const sub = new Uint8Array(raw, 512, 4);
    sub.set([4, 5, 6, 7]);

    const cloned = cloneOwnedPublicationAsset({ raw, sub });
    expect(cloned.raw).not.toBe(raw);
    expect(cloned.raw.byteLength).toBe(1024);
    expect(cloned.sub.buffer).toBe(cloned.raw);
    expect(cloned.sub.byteOffset).toBe(512);
    expect([...cloned.sub]).toEqual([4, 5, 6, 7]);
  });
});

describe('renderPublicationAssetTransfers for assetVersions', () => {
  it('collects Transferable ArrayBuffers for non-mesh assetVersions (e.g. texture) as well as mesh payloads', () => {
    const record = new ArrayBuffer(64);
    const texturePixels = new Uint8Array([255, 0, 128, 255]);
    const meshPositions = new Float32Array([0, 1, 2]);

    const message = {
      record,
      side: {
        assetVersions: [
          {
            handle: 10,
            revision: 1,
            value: { kind: 'texture', width: 1, height: 1, data: texturePixels },
          },
          {
            handle: 11,
            revision: 1,
            value: { kind: 'mesh', positions: meshPositions },
          },
        ],
      },
    } as unknown as RenderPublicationMessage;

    const assetTransfers = renderPublicationAssetTransfers(message);
    expect(assetTransfers).toContain(texturePixels.buffer);
    expect(assetTransfers).toContain(meshPositions.buffer);
    expect(assetTransfers).not.toContain(record);

    const sendTransfers = renderPublicationSendTransfers(message);
    expect(sendTransfers).toContain(record);
    expect(sendTransfers).toContain(texturePixels.buffer);
    expect(sendTransfers).toContain(meshPositions.buffer);
    expect(new Set(sendTransfers).size).toBe(sendTransfers.length);
  });
});
