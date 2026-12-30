// Lightweight Dawn GPU physical-invariant tests (no VK_KHR_ray_query required).
// Runs in standard Ubuntu CI `vitest-dawn` on every PR:
//   1. Masked cutout SceneVelocity depth/velocity prepass parity with forward-opaque
//      under UV transform + flipY + separate green-channel alphaTexture.
//   2. Histogram Eye Adaptation (`auto`) dark -> bright -> dark convergence.

import { describe, expect, it } from 'vitest';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
  type SceneVelocityDrawItem,
} from '../index.js';
import { createAutoExposureKernelFeature } from '../pipeline/features/auto-exposure-feature.js';
import { createSceneVelocityKernelFeature } from '../pipeline/features/scene-velocity-feature.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

function makeQuadMesh(halfW: number, halfH: number) {
  const positions = new Float32Array([
    -halfW,
    -halfH,
    0,
    halfW,
    -halfH,
    0,
    halfW,
    halfH,
    0,
    -halfW,
    halfH,
    0,
  ]);
  const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
  const maskedPosUv = new Float32Array(4 * 5);
  for (let i = 0; i < 4; i++) {
    maskedPosUv[i * 5 + 0] = positions[i * 3 + 0] ?? 0;
    maskedPosUv[i * 5 + 1] = positions[i * 3 + 1] ?? 0;
    maskedPosUv[i * 5 + 2] = positions[i * 3 + 2] ?? 0;
    maskedPosUv[i * 5 + 3] = uvs[i * 2 + 0] ?? 0;
    maskedPosUv[i * 5 + 4] = uvs[i * 2 + 1] ?? 0;
  }
  return {
    positions,
    maskedPosUv,
    vertices: packKernelMeshVertices(positions, normals, uvs),
    indices,
  };
}

function translationMat(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function buildCamera(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  fovDeg = 50,
) {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const viewProj = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  kernelMat4Perspective((fovDeg * Math.PI) / 180, 1, 0.1, 100, proj);
  kernelMat4Multiply(proj, view, viewProj);
  return { position: eye, view, proj, viewProj, near: 0.1, far: 100 };
}

function makeSeparateChannelMaskTexture(): Uint8Array {
  // 2x2 texture where ONLY green channel carries the cutout mask (alpha=255 everywhere):
  //   row y=0 (top):    [left=opaque (g=255), right=cutout (g=0)]
  //   row y=1 (bottom): [left=cutout (g=0),   right=opaque (g=255)]
  // With flipY=true + uvTransform=[1,0,0,1,0,0], top-left and bottom-right swap cleanly
  // between top/bottom; any mismatch in flipY, uvTransform, or alphaTextureChannel=1 causes
  // depth prepass rejection on the foreground or background.
  return new Uint8Array([0, 255, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 255, 0, 255]);
}

function samplePixelRgb(pixels: Uint8Array, width: number, x: number, y: number) {
  const o = (y * width + x) * 4;
  return { r: pixels[o] ?? 0, g: pixels[o + 1] ?? 0, b: pixels[o + 2] ?? 0 };
}

function measureMeanLuma(pixels: Uint8Array, width: number, height: number): number {
  let sum = 0;
  const total = width * height;
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    sum +=
      0.2126 * (pixels[o] ?? 0) + 0.7152 * (pixels[o + 1] ?? 0) + 0.0722 * (pixels[o + 2] ?? 0);
  }
  return sum / Math.max(1, total);
}

describe('render-kernel lighting & masked velocity Dawn invariants', () => {
  it('matches masked cutout SceneVelocity prepass against forward-opaque with uvTransform, flipY, and separate alphaTexture', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const assets = kernel.assets as KernelAssetApi & KernelOwnedAssetApi;
    const size = 64;
    const deviceErrors: string[] = [];
    const offError = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const vel = createSceneVelocityKernelFeature(assets).unwrap();
    const quad = makeQuadMesh(1.1, 1.1);
    const posBuf = assets
      .createBuffer(
        { size: quad.positions.byteLength, usage: 0x20 | 0x08, label: 'inv.pos' },
        new Uint8Array(quad.positions.buffer),
      )
      .unwrap();
    const maskedBuf = assets
      .createBuffer(
        { size: quad.maskedPosUv.byteLength, usage: 0x20 | 0x08, label: 'inv.maskedPosUv' },
        new Uint8Array(quad.maskedPosUv.buffer),
      )
      .unwrap();
    const idxBuf = assets
      .createBuffer(
        { size: quad.indices.byteLength, usage: 0x10 | 0x08, label: 'inv.idx' },
        new Uint8Array(quad.indices.buffer),
      )
      .unwrap();
    const nearestSampler = assets
      .createSampler({
        magFilter: 'nearest',
        minFilter: 'nearest',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
      })
      .unwrap();
    const alphaMaskTex = assets
      .createTexture(
        {
          width: 2,
          height: 2,
          format: 'rgba8unorm',
          usage: 0x04 | 0x02,
          label: 'inv.alphaMask',
        },
        makeSeparateChannelMaskTexture(),
      )
      .unwrap();
    try {
      renderer.ensureMesh({ key: 'quad', vertices: quad.vertices, indices: quad.indices }).unwrap();
      renderer
        .ensureTexture({
          key: 'maskTex',
          width: 2,
          height: 2,
          format: 'rgba8unorm',
          data: makeSeparateChannelMaskTexture(),
        })
        .unwrap();
      renderer
        .ensureSampler('nearest', {
          magFilter: 'nearest',
          minFilter: 'nearest',
          addressModeU: 'repeat',
          addressModeV: 'repeat',
        })
        .unwrap();
      const uvTransform: readonly [number, number, number, number, number, number] = [
        1, 0, 0, 1, 0.5, 0,
      ];
      renderer
        .ensureMaterial({
          key: 'bgRed',
          baseColor: [0.95, 0.05, 0.05, 1],
          unlit: true,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'fgMaskedGreen',
          baseColor: [0.05, 0.95, 0.08, 1],
          unlit: true,
          alphaCutoff: 0.5,
          alphaTextureKey: 'maskTex',
          alphaTextureChannel: 1,
          flipYBaseColor: true,
          uvTransform,
          samplerKey: 'nearest',
        })
        .unwrap();

      vel.setActive(true);
      renderer.registerFeature(vel.feature).unwrap();

      const bgWorld = translationMat(0, 0, -0.5);
      const fgWorld = translationMat(0, 0, 0.25);
      const cam = buildCamera([0, 0, 2.2], [0, 0, 0], 50);

      const draws: SceneVelocityDrawItem[] = [
        {
          vertexBuf: posBuf,
          vertexCount: 4,
          indexBuf: idxBuf,
          indexCount: 6,
          isUint32: false,
          currModel: bgWorld,
          prevModel: bgWorld,
          writeVelocity: false,
          motionValid: true,
          reactive: 0,
        },
        {
          vertexBuf: posBuf,
          maskedVertexBuf: maskedBuf,
          vertexCount: 4,
          indexBuf: idxBuf,
          indexCount: 6,
          isUint32: false,
          currModel: fgWorld,
          prevModel: fgWorld,
          writeVelocity: true,
          motionValid: true,
          reactive: 0,
          alphaCutoff: 0.5,
          alphaMaskTextureId: alphaMaskTex,
          alphaTextureChannel: 1,
          alphaSamplerId: nearestSampler,
          baseColorAlpha: 1,
          uvTransform,
          flipY: true,
        },
      ];
      vel.setDraws(draws);

      const frame = {
        width: size,
        height: size,
        camera: { ...cam, tonemap: 'none' as const, exposure: 1.0 },
        objects: [
          { entityId: 1, meshKey: 'quad', materialKey: 'bgRed', worldMatrix: bgWorld },
          { entityId: 2, meshKey: 'quad', materialKey: 'fgMaskedGreen', worldMatrix: fgWorld },
        ],
        lights: [],
        ambientColor: [0, 0, 0] as const,
      };
      expect(renderer.renderFrame(frame).ok).toBe(true);
      expect(renderer.renderFrame({ ...frame, readbackTicketId: 8101 }).ok).toBe(true);
      const pixels = (await renderer.readbackTicket(8101)).unwrap().pixels;

      expect(deviceErrors).toEqual([]);
      // Sample the four quadrants of the quad: with uvTransform offset u+0.5 and flipY=true,
      // two diagonally opposite quadrants must be green foreground and the other two red background.
      const qTL = samplePixelRgb(pixels, size, 16, 16);
      const qTR = samplePixelRgb(pixels, size, 48, 16);
      const qBL = samplePixelRgb(pixels, size, 16, 48);
      const qBR = samplePixelRgb(pixels, size, 48, 48);
      const isGreen = (c: { r: number; g: number; b: number }) => c.g > 200 && c.r < 90;
      const isRed = (c: { r: number; g: number; b: number }) => c.r > 200 && c.g < 90;

      const greens = [qTL, qTR, qBL, qBR].filter(isGreen).length;
      const reds = [qTL, qTR, qBL, qBR].filter(isRed).length;
      expect(greens).toBe(2);
      expect(reds).toBe(2);
      // Exact quadrant parity for uvTransform=[1,0,0,1,0.5,0] + flipY=true + green-channel mask:
      // top-left & bottom-right are cutout holes (red background); top-right & bottom-left are green foreground.
      expect(isRed(qTL)).toBe(true);
      expect(isGreen(qTR)).toBe(true);
      expect(isGreen(qBL)).toBe(true);
      expect(isRed(qBR)).toBe(true);
    } finally {
      offError();
      vel.dispose();
      renderer.dispose();
      assets.destroyBuffer(posBuf);
      assets.destroyBuffer(maskedBuf);
      assets.destroyBuffer(idxBuf);
      assets.destroyTexture(alphaMaskTex);
      assets.destroySampler(nearestSampler);
      kernel.dispose();
    }
  }, 30_000);

  it('converges Eye Adaptation smoothly across dark -> bright -> dark transitions', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const assets = kernel.assets as KernelAssetApi & KernelOwnedAssetApi;
    const size = 64;
    const deviceErrors: string[] = [];
    const offError = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
      hdrFormat: 'rgba16float',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const autoExp = createAutoExposureKernelFeature(assets, {
      hdrFormat: 'rgba16float',
      mode: 'auto',
      compensationEv: 0,
      minBrightness: -6,
      maxBrightness: 4,
      rates: [3.5, 2.0],
      fallback: 1.0,
    }).unwrap();
    try {
      renderer.registerFeature(autoExp.feature).unwrap();
      const quad = makeQuadMesh(2.0, 2.0);
      renderer.ensureMesh({ key: 'wall', vertices: quad.vertices, indices: quad.indices }).unwrap();
      renderer
        .ensureMaterial({
          key: 'darkWall',
          baseColor: [0.02, 0.02, 0.02, 1],
          emissive: [0.02, 0.02, 0.02],
          unlit: true,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'brightWall',
          baseColor: [1, 1, 1, 1],
          emissive: [8.0, 8.0, 8.0],
          unlit: true,
        })
        .unwrap();

      const cam = buildCamera([0, 0, 2.2], [0, 0, 0], 50);
      const wallWorld = translationMat(0, 0, 0);
      let nextTicket = 8200;
      const runPhase = async (materialKey: 'darkWall' | 'brightWall', frames: number) => {
        const lumas: number[] = [];
        for (let f = 0; f < frames; f++) {
          const ticketId = nextTicket++;
          renderer
            .renderFrame({
              width: size,
              height: size,
              deltaSeconds: 0.12,
              camera: {
                ...cam,
                tonemap: 'filmic' as const,
                exposure: 1.0,
                autoExposure: {
                  mode: 'auto',
                  compensationEv: 0,
                  minBrightness: -6,
                  maxBrightness: 4,
                  rates: [3.5, 2.0],
                  fallback: 1.0,
                },
              },
              objects: [{ entityId: 1, meshKey: 'wall', materialKey, worldMatrix: wallWorld }],
              lights: [],
              ambientColor: [0, 0, 0] as const,
              readbackTicketId: ticketId,
            })
            .unwrap();
          const pixels = (await renderer.readbackTicket(ticketId)).unwrap().pixels;
          lumas.push(measureMeanLuma(pixels, size, size));
        }
        return lumas;
      };

      const darkStart = await runPhase('darkWall', 14);
      const brightMid = await runPhase('brightWall', 14);
      const darkRecover = await runPhase('darkWall', 14);

      expect(deviceErrors).toEqual([]);
      // Cold start: Eye Adaptation snaps immediately to middle gray (~120) without a black first frame.
      expect(darkStart[0] ?? 0).toBeGreaterThan(90);
      expect(darkStart[0] ?? 0).toBeLessThan(150);
      expect(Math.abs((darkStart[13] ?? 0) - (darkStart[0] ?? 0))).toBeLessThan(5);
      // Dark -> bright transition: starts overexposed, then adapts smoothly downward toward middle gray.
      expect(brightMid[0] ?? 0).toBeGreaterThan(220);
      expect(brightMid[0] ?? 0).toBeGreaterThan((brightMid[13] ?? 0) + 60);
      expect(brightMid[13] ?? 0).toBeLessThan(170);
      expect(brightMid[13] ?? 0).toBeGreaterThan(90);
      // Bright -> dark transition: starts crushed after bright adaptation, then recovers smoothly upward.
      expect(darkRecover[0] ?? 0).toBeLessThan(20);
      expect(darkRecover[13] ?? 0).toBeGreaterThan((darkRecover[0] ?? 0) + 25);
    } finally {
      offError();
      autoExp.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  }, 30_000);

  it('adapts Eye Adaptation upward in dim interiors below 2^-10 with a bright window sliver while ignoring pure-black void', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const assets = kernel.assets as KernelAssetApi & KernelOwnedAssetApi;
    const size = 64;
    const deviceErrors: string[] = [];
    const offError = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
      hdrFormat: 'rgba16float',
      defaultClearColor: [0, 0, 0, 1],
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const autoExp = createAutoExposureKernelFeature(assets, {
      hdrFormat: 'rgba16float',
      mode: 'auto',
      compensationEv: 0,
      minBrightness: -11,
      maxBrightness: 20,
      rates: [3.0, 1.0],
      fallback: 1.0,
    }).unwrap();
    try {
      renderer.registerFeature(autoExp.feature).unwrap();
      const bigWall = makeQuadMesh(3.0, 3.0);
      const sliver = makeQuadMesh(0.45, 0.45);
      renderer
        .ensureMesh({ key: 'dim-bg', vertices: bigWall.vertices, indices: bigWall.indices })
        .unwrap();
      renderer
        .ensureMesh({ key: 'sliver', vertices: sliver.vertices, indices: sliver.indices })
        .unwrap();
      // 1.5e-4 is well below 2^-10 (~9.76e-4), reproducing dimly-lit 1st-floor indoor corridors.
      renderer
        .ensureMaterial({
          key: 'dimInterior',
          baseColor: [1, 1, 1, 1],
          emissive: [0.00015, 0.00015, 0.00015],
          unlit: true,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'windowSliver',
          baseColor: [1, 1, 1, 1],
          emissive: [0.08, 0.08, 0.08],
          unlit: true,
        })
        .unwrap();

      const cam = buildCamera([0, 0, 2.2], [0, 0, 0], 50);
      const renderSettled = async (
        objects: readonly {
          readonly entityId: number;
          readonly meshKey: string;
          readonly materialKey: string;
          readonly worldMatrix: Float32Array;
        }[],
        baseTicket: number,
      ) => {
        autoExp.resetHistory();
        let pixels = new Uint8Array(0);
        for (let f = 0; f < 10; f++) {
          const ticketId = baseTicket + f;
          renderer
            .renderFrame({
              width: size,
              height: size,
              deltaSeconds: 0.1,
              camera: {
                ...cam,
                tonemap: 'filmic' as const,
                exposure: 1.0,
                autoExposure: {
                  mode: 'auto',
                  compensationEv: 0,
                  minBrightness: -11,
                  maxBrightness: 20,
                  rates: [3.0, 1.0],
                  fallback: 1.0,
                },
              },
              objects,
              lights: [],
              ambientColor: [0, 0, 0] as const,
              readbackTicketId: ticketId,
            })
            .unwrap();
          pixels = (await renderer.readbackTicket(ticketId)).unwrap().pixels;
        }
        return pixels;
      };

      // Case 1: Dim interior (< 2^-10) covering most of the frame + small bright window sliver.
      const interiorPixels = await renderSettled(
        [
          {
            entityId: 1,
            meshKey: 'dim-bg',
            materialKey: 'dimInterior',
            worldMatrix: translationMat(0, 0, 0),
          },
          {
            entityId: 2,
            meshKey: 'sliver',
            materialKey: 'windowSliver',
            worldMatrix: translationMat(0.65, 0.55, 0.05),
          },
        ],
        8300,
      );
      const wallPx = samplePixelRgb(interiorPixels, size, 12, 52);
      const wallLuma = 0.2126 * wallPx.r + 0.7152 * wallPx.g + 0.0722 * wallPx.b;

      // Case 2: Pure-black [0,0,0] void surrounding the same bright quad must NOT inflate exposure.
      const voidPixels = await renderSettled(
        [
          {
            entityId: 2,
            meshKey: 'sliver',
            materialKey: 'windowSliver',
            worldMatrix: translationMat(0, 0, 0.05),
          },
        ],
        8320,
      );
      const quadPx = samplePixelRgb(voidPixels, size, 32, 32);
      const quadLuma = 0.2126 * quadPx.r + 0.7152 * quadPx.g + 0.0722 * quadPx.b;

      expect(deviceErrors).toEqual([]);
      // Dim interior must adapt upward into legible middle gray instead of staying crushed near 0.
      expect(wallLuma).toBeGreaterThan(75);
      expect(wallLuma).toBeLessThan(185);
      // Pure-black void pixels stay excluded so the bright quad exposes near middle gray (~115).
      expect(quadLuma).toBeGreaterThan(80);
      expect(quadLuma).toBeLessThan(165);
    } finally {
      offError();
      autoExp.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  }, 30_000);
});
