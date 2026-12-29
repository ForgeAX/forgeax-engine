// Dawn Metal GPU regression test verifying split-worker DebugLines transport:
// debugLines(srcWorld) -> createRenderPublisher -> encode -> decode -> applyReceivedScene
// -> createDebugLineSync -> KernelRenderHost renders visible wireframe lines on GPU and clears cleanly.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { quat } from '@forgeax/engine-math';
import { Camera, perspective } from '@forgeax/engine-render';
import { KernelRenderHost } from '@forgeax/engine-render/kernel';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { debugLines, GlobalTransform, propagateTransforms, Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { createOwnedHeadlessKernel } from '../../../../render/src/kernel/__tests__/owned-kernel.fixture';
import { createDebugLineSync } from '../../kernel-compat-helpers';
import { createReceivedAssetTable } from '../received-asset-table';
import {
  applyReceivedScene,
  createReceivedCameraTargets,
  createReceivedReplica,
} from '../received-scene';
import { createRenderPublisher, decodeRenderPublication } from '../record';

function writeRgbaPng(filePath: string, width: number, height: number, rgba: Uint8Array): void {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Uint8Array) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++)
      c = (crcTable[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
    return out;
  };
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width, false);
  iv.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width * 4)] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (1 + width * 4) + 1);
  }
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const parts = [
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', new Uint8Array(0)),
  ];
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const png = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    png.set(p, off);
    off += p.length;
  }
  writeFileSync(filePath, png);
}

function countGreenWireframePixels(pixels: Uint8Array): number {
  let count = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const r = pixels[i] ?? 0;
    const g = pixels[i + 1] ?? 0;
    const b = pixels[i + 2] ?? 0;
    if (g > 150 && g > r + 80 && g > b + 80) count++;
  }
  return count;
}

describe('split-worker DebugLines GPU rendering (Dawn Metal)', () => {
  it('renders DebugLines transported via RenderPublication and clears them when removed', async () => {
    const width = 128;
    const height = 128;
    const kernel = await createOwnedHeadlessKernel();
    const host = KernelRenderHost.create(kernel, {
      renderPlugins: [standard3dBrowserPlugin()],
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();

    const srcAssets = new AssetRegistry();
    const srcWorld = new World({ assets: srcAssets });
    const dstAssets = new AssetRegistry();
    const dstWorld = new World({ assets: dstAssets });
    for (const c of [Transform, GlobalTransform, Camera]) {
      srcWorld.components.register(c);
      dstWorld.components.register(c);
    }

    const eye: [number, number, number] = [0, 0, 5];
    const target: [number, number, number] = [0, 0, 0];
    srcWorld
      .spawn(
        {
          component: Transform,
          data: {
            pos: new Float32Array(eye),
            quat: quat.fromLookAt(quat.create(), eye, target, [0, 1, 0]),
          },
        },
        {
          component: Camera,
          data: {
            ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
            clearColor: new Float32Array([0.05, 0.05, 0.08, 1]),
          },
        },
      )
      .unwrap();
    propagateTransforms(srcWorld);

    const publisher = createRenderPublisher(srcWorld, srcAssets, { streamId: 1, epoch: 1 });
    const table = createReceivedAssetTable({ assets: dstAssets, targetSource: () => undefined });
    const targets = createReceivedCameraTargets();
    const replica = createReceivedReplica(dstWorld, targets, (h) => table.handles.get(h));
    const debugLineSync = createDebugLineSync();

    const captureDir = process.env.FORGEAX_DEBUG_LINES_CAPTURE_DIR;
    if (captureDir) mkdirSync(captureDir, { recursive: true });

    const stepAndRender = async (t: number, ticketId: number, fileName?: string) => {
      const candidate = publisher.prepare(t, false).unwrap();
      const decoded = decodeRenderPublication(candidate.message).unwrap();
      table.accept(decoded).unwrap();
      applyReceivedScene(dstWorld, replica, decoded, () => true).unwrap();
      candidate.accept();
      publisher.recycle(decoded.revision, [candidate.message.record]).unwrap();
      propagateTransforms(dstWorld);
      expect(debugLineSync.sync(dstWorld, host)).toBeUndefined();
      host
        .renderWorld(dstWorld, { width, height, elapsedSeconds: t, readbackTicketId: ticketId })
        .unwrap();
      const rb = (await host.readbackTicket(ticketId)).unwrap();
      if (captureDir && fileName) {
        writeRgbaPng(join(captureDir, fileName), width, height, rb.pixels);
      }
      return countGreenWireframePixels(rb.pixels);
    };

    try {
      // Frame 1: no DebugLines published yet (baseline / "before" state)
      const beforePixels = await stepAndRender(0.016, 7101, 'debug-lines-before.png');
      expect(beforePixels).toBe(0);

      // Frame 2: publish bright green wireframe cross + square (simulating PhysicsDebugLines 'G')
      const lines = new Float32Array([
        -1.5, -1.5, 0, 0, 1, 0, 1, 1.5, -1.5, 0, 0, 1, 0, 1, 1.5, -1.5, 0, 0, 1, 0, 1, 1.5, 1.5, 0,
        0, 1, 0, 1, 1.5, 1.5, 0, 0, 1, 0, 1, -1.5, 1.5, 0, 0, 1, 0, 1, -1.5, 1.5, 0, 0, 1, 0, 1,
        -1.5, -1.5, 0, 0, 1, 0, 1, -1.5, -1.5, 0, 0, 1, 0, 1, 1.5, 1.5, 0, 0, 1, 0, 1, -1.5, 1.5, 0,
        0, 1, 0, 1, 1.5, -1.5, 0, 0, 1, 0, 1,
      ]);
      debugLines(srcWorld).replace('physics', lines, lines.length);
      const afterPixels = await stepAndRender(0.032, 7102, 'debug-lines-after.png');
      expect(afterPixels).toBeGreaterThan(80);

      // Frame 3: clear DebugLines -> GPU clears cleanly back to 0 wireframe pixels
      debugLines(srcWorld).clear('physics');
      const clearedPixels = await stepAndRender(0.048, 7103, 'debug-lines-cleared.png');
      expect(clearedPixels).toBe(0);
    } finally {
      publisher.dispose();
      table.dispose();
      host.dispose();
      kernel.dispose();
      srcAssets.dispose();
      dstAssets.dispose();
    }
  });
});
