// Real Metal/Dawn GPU parity tests for pre-tonemap `linear-hdr` (rgba16float, 8B/px),
// post-tonemap `linear-ldr` (rgba16float, 8B/px), `final-display` coexistence, and
// `ecs-editor-assistance-sync` `read()`/`get()` mesh asset resolution.

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createPrimitiveMesh } from '@forgeax/engine-geometry';
import {
  Camera,
  editorAssistance,
  Materials,
  MeshFilter,
  MeshRenderer,
  orthographic,
  perspective,
  TONEMAP_ACES_FILMIC,
  TONEMAP_REINHARD,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import type { MaterialAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { createKernelCompatRenderer } from '../createKernelCompatRenderer';

function decodeFloat16(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits >>> 10) & 0x1f;
  const frac = bits & 0x03ff;
  if (exp === 0) return sign * 2 ** -14 * (frac / 1024);
  if (exp === 31) return frac === 0 ? sign * Number.POSITIVE_INFINITY : Number.NaN;
  return sign * 2 ** (exp - 15) * (1 + frac / 1024);
}

function readHalf4(
  bytes: Uint8Array,
  bytesPerRow: number,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const off = y * bytesPerRow + x * 8;
  return [
    decodeFloat16(dv.getUint16(off, true)),
    decodeFloat16(dv.getUint16(off + 2, true)),
    decodeFloat16(dv.getUint16(off + 4, true)),
    decodeFloat16(dv.getUint16(off + 6, true)),
  ];
}

function linearToSrgb(c: number): number {
  const v = Math.min(Math.max(c, 0), 1);
  return v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
}

function createOffscreenCanvas(
  width: number,
  height: number,
): {
  readonly canvas: HTMLCanvasElement;
  readonly getDevice: () => GPUDevice | undefined;
} {
  let target: GPUTexture | undefined;
  let capturedDevice: GPUDevice | undefined;
  const canvas = {
    width,
    height,
    getContext(kind: string) {
      if (kind !== 'webgpu') return null;
      return {
        configure(desc: { readonly device: GPUDevice; readonly format?: GPUTextureFormat }) {
          capturedDevice ??= desc.device;
          target ??= desc.device.createTexture({
            size: { width, height, depthOrArrayLayers: 1 },
            format: desc.format ?? 'rgba8unorm',
            usage: 0x10 | 0x01,
          });
        },
        unconfigure() {},
        getCurrentTexture() {
          if (target === undefined) throw new Error('swapchain target not configured');
          return target;
        },
      };
    },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLCanvasElement;
  return { canvas, getDevice: () => capturedDevice };
}

describe('Module 5 Real Metal/Dawn GPU HDR/LDR Readback & EditorAssistance Mesh Sync', () => {
  it('observes rgba16float pre-tonemap linear-hdr (>1.0), post-tonemap linear-ldr, and sRGB final-display', async () => {
    const width = 32;
    const height = 32;
    const { canvas } = createOffscreenCanvas(width, height);
    const created = await createKernelCompatRenderer(canvas, { outputFormat: 'rgba8unorm' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { renderer, assets } = created.value;
    const native = created.value.device?.nativeDevice();
    const nativeDev = native?.ok ? native.value : undefined;
    nativeDev?.pushErrorScope('validation');
    try {
      const world = new World({ assets });
      const lease = renderer.attach(world).unwrap();
      const quad = assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();
      // Author raw linear HDR color [3.5, 0.25, 0.1, 1] directly on an unlit surface.
      const hdrMat = assets
        .create<MaterialAsset>({
          ...Materials.unlit([1, 1, 1, 1]),
          values: { baseColor: [3.5, 0.25, 0.1, 1] },
        })
        .unwrap();
      world.spawn(
        { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [4, 4, 1] } },
        { component: MeshFilter, data: { assetHandle: quad } },
        { component: MeshRenderer, data: { materials: [hdrMat] } },
      );
      world.spawn(
        { component: Transform, data: { pos: [0, 0, 5], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
        {
          component: Camera,
          data: {
            ...orthographic({ left: -1, right: 1, bottom: -1, top: 1, near: 0.1, far: 20 }),
            tonemap: TONEMAP_REINHARD,
            clearColor: [0, 0, 0, 1],
          },
        },
      );

      // 1. Observe all three domains simultaneously in one frame.
      renderer.requestObservation?.(['linear-hdr', 'linear-ldr', 'final-display']).unwrap();
      const receipt = renderer.draw({ source: lease }).unwrap();
      await receipt.completed;

      const observed = (
        await renderer.observe(receipt, {
          include: ['linear-hdr', 'linear-ldr', 'final-display'],
        })
      ).unwrap();
      const hdrObs = observed.observations?.find((o) => o.domain === 'linear-hdr');
      const ldrObs = observed.observations?.find((o) => o.domain === 'linear-ldr');
      const dispObs = observed.observations?.find((o) => o.domain === 'final-display');

      expect(hdrObs).toBeDefined();
      expect(ldrObs).toBeDefined();
      expect(dispObs).toBeDefined();
      if (!hdrObs || !ldrObs || !dispObs) return;

      // Pre-tonemap linear-hdr: rgba16float (8B/px), un-clamped HDR radiance ~3.5.
      expect(hdrObs.metadata.format).toBe('rgba16float');
      expect(hdrObs.metadata.bytesPerRow).toBe(width * 8);
      expect(hdrObs.bytes.byteLength).toBe(width * height * 8);
      const [hr, hg, hb] = readHalf4(hdrObs.bytes, hdrObs.metadata.bytesPerRow, 16, 16);
      expect(Number.isFinite(hr)).toBe(true);
      expect(hr).toBeGreaterThan(3.0);
      expect(hr).toBeLessThan(4.0);
      expect(hg).toBeCloseTo(0.25, 1);
      expect(hb).toBeCloseTo(0.1, 1);

      // Post-tonemap linear-ldr: rgba16float (8B/px), Reinhard(3.5) = 3.5 / 4.5 = 0.7778 (linear!).
      expect(ldrObs.metadata.format).toBe('rgba16float');
      expect(ldrObs.metadata.bytesPerRow).toBe(width * 8);
      expect(ldrObs.bytes.byteLength).toBe(width * height * 8);
      const [lr, lg] = readHalf4(ldrObs.bytes, ldrObs.metadata.bytesPerRow, 16, 16);
      expect(lr).toBeCloseTo(3.5 / 4.5, 2);
      expect(lg).toBeCloseTo(0.25 / 1.25, 2);

      // Final display: rgba8unorm (4B/px), sRGB-encoded Reinhard output.
      expect(dispObs.metadata.format).toBe('rgba8unorm');
      expect(dispObs.metadata.bytesPerRow).toBe(width * 4);
      const dispOff = 16 * dispObs.metadata.bytesPerRow + 16 * 4;
      const dr = dispObs.bytes[dispOff] ?? 0;
      const expectedSrgbR = Math.round(linearToSrgb(3.5 / 4.5) * 255);
      expect(Math.abs(dr - expectedSrgbR)).toBeLessThanOrEqual(3);

      // 2. Standalone linear-hdr observation (without final-display) keeps swapchain intact.
      renderer.requestObservation?.(['linear-hdr']).unwrap();
      const hdrOnlyReceipt = renderer.draw({ source: lease }).unwrap();
      await hdrOnlyReceipt.completed;
      const hdrOnly = (
        await renderer.observe(hdrOnlyReceipt, { include: ['linear-hdr'] })
      ).unwrap();
      const hdrOnlyImg = hdrOnly.observations?.find((o) => o.domain === 'linear-hdr');
      expect(hdrOnlyImg?.metadata.format).toBe('rgba16float');
      expect(hdrOnlyImg?.metadata.bytesPerRow).toBe(width * 8);

      if (nativeDev !== undefined) {
        expect(await nativeDev.popErrorScope()).toBeNull();
      }
    } finally {
      renderer.dispose();
    }
  });

  it('resolves EditorAssistance mesh overlays via real AssetRegistry snapshot/read Result<MeshAsset>', async () => {
    const { canvas } = createOffscreenCanvas(96, 96);
    const created = await createKernelCompatRenderer(canvas, { outputFormat: 'rgba8unorm' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const { renderer, host } = created.value;
    const nativeRes = created.value.device?.nativeDevice();
    const native = nativeRes?.ok ? nativeRes.value : undefined;
    native?.pushErrorScope('validation');
    try {
      const backing = new AssetRegistry();
      const boxMesh = createBoxGeometry(1.5, 1.5, 1.5).unwrap();
      const meshHandle = backing.create(boxMesh).unwrap();
      const matHandle = backing.create(Materials.unlit([0.1, 0.1, 0.1, 1])).unwrap();

      const world = new World({ assets: backing });
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [matHandle] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 4], quat: [0, 0, 0, 1], scale: [1, 1, 1] } },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 4, aspect: 1, near: 0.1, far: 100 }),
              tonemap: TONEMAP_ACES_FILMIC,
            },
          },
        )
        .unwrap();

      // Baseline render with overlay disabled.
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 801 }).unwrap();
      const plainPx = (await host.readbackTicket(801)).unwrap().pixels;

      // Enable a contributed mesh overlay (mirrors `model-render.ts` `overlays: ['sharp']`)
      // and verify `ecs-editor-assistance-sync` resolves `Result<MeshAsset>` and draws pixels.
      const assist = editorAssistance(world);
      assist.configure({ enabled: true }).unwrap();
      assist
        .contribute('sharp-overlay', [
          {
            kind: 'mesh',
            mesh: meshHandle,
            transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
            color: [1, 0, 1, 1],
            depth: 'always',
          },
        ])
        .unwrap();
      host.renderWorld(world, { width: 96, height: 96, readbackTicketId: 802 }).unwrap();
      const overlayPx = (await host.readbackTicket(802)).unwrap().pixels;

      let diffPixels = 0;
      for (let i = 0; i < plainPx.length; i += 4) {
        const d =
          Math.abs((plainPx[i] ?? 0) - (overlayPx[i] ?? 0)) +
          Math.abs((plainPx[i + 1] ?? 0) - (overlayPx[i + 1] ?? 0)) +
          Math.abs((plainPx[i + 2] ?? 0) - (overlayPx[i + 2] ?? 0));
        if (d > 24) diffPixels += 1;
      }
      expect(diffPixels).toBeGreaterThan(50);
      if (native !== undefined) {
        expect(await native.popErrorScope()).toBeNull();
      }
    } finally {
      renderer.dispose();
    }
  });
});
