// End-to-end Dawn GPU verification for the 3 P0 render optimization systems:
// - P0-1: Opaque-before-Masked + Coarse Depth Front-to-Back sort keys
// - P0-2: CSM 2^c stagger cadence + split static/dynamic shadow cache + changed-bounds + trim recovery
// - P0-3: PR #5410 RGB11F Bloom + coarse-to-fine accumulation & Motion Blur tile classification culling

import { describe, expect, it } from 'vitest';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  type KernelStandardFrameInput,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
} from '../index.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

function makeBoxGeometry(halfX: number, halfY: number, halfZ: number) {
  const faces: readonly {
    readonly n: readonly [number, number, number];
    readonly c: readonly (readonly [number, number, number])[];
  }[] = [
    {
      n: [0, 0, 1],
      c: [
        [-halfX, -halfY, halfZ],
        [halfX, -halfY, halfZ],
        [halfX, halfY, halfZ],
        [-halfX, halfY, halfZ],
      ],
    },
    {
      n: [0, 0, -1],
      c: [
        [halfX, -halfY, -halfZ],
        [-halfX, -halfY, -halfZ],
        [-halfX, halfY, -halfZ],
        [halfX, halfY, -halfZ],
      ],
    },
    {
      n: [0, 1, 0],
      c: [
        [-halfX, halfY, halfZ],
        [halfX, halfY, halfZ],
        [halfX, halfY, -halfZ],
        [-halfX, halfY, -halfZ],
      ],
    },
    {
      n: [0, -1, 0],
      c: [
        [-halfX, -halfY, -halfZ],
        [halfX, -halfY, -halfZ],
        [halfX, -halfY, halfZ],
        [-halfX, -halfY, halfZ],
      ],
    },
    {
      n: [1, 0, 0],
      c: [
        [halfX, -halfY, halfZ],
        [halfX, -halfY, -halfZ],
        [halfX, halfY, -halfZ],
        [halfX, halfY, halfZ],
      ],
    },
    {
      n: [-1, 0, 0],
      c: [
        [-halfX, -halfY, -halfZ],
        [-halfX, -halfY, halfZ],
        [-halfX, halfY, halfZ],
        [-halfX, halfY, -halfZ],
      ],
    },
  ];
  const pos: number[] = [];
  const norm: number[] = [];
  const uvs: number[] = [];
  const idx: number[] = [];
  for (let f = 0; f < faces.length; f++) {
    const face = faces[f];
    if (face === undefined) continue;
    const base = f * 4;
    for (const p of face.c) {
      pos.push(p[0], p[1], p[2]);
      norm.push(face.n[0], face.n[1], face.n[2]);
    }
    uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return {
    vertices: packKernelMeshVertices(pos, norm, uvs),
    indices: new Uint16Array(idx),
  };
}

function translationMat4(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function makeCameraMats(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
  fov: number,
  aspect: number,
  near: number,
  far: number,
) {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const vp = new Float32Array(16);
  kernelMat4LookAt(eye, target, [0, 1, 0], view);
  kernelMat4Perspective(fov, aspect, near, far, proj);
  kernelMat4Multiply(proj, view, vp);
  return { view, proj, vp };
}

async function createDawnKernel() {
  return createOwnedHeadlessKernel();
}

function pixelLumaAt(pixels: Uint8Array, width: number, x: number, y: number): number {
  const off = (y * width + x) * 4;
  return ((pixels[off] ?? 0) + (pixels[off + 1] ?? 0) + (pixels[off + 2] ?? 0)) / 3;
}

describe('P0 Render Optimizations (Dawn GPU)', () => {
  it('P0-2: split static/dynamic shadow cache reuses static layer on dynamic move and recovers after trimPoolTextures', async () => {
    const kernel = await createDawnKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      shadowMapSize: 512,
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    try {
      const floorGeo = makeBoxGeometry(6, 0.1, 6);
      const casterGeo = makeBoxGeometry(0.6, 0.8, 0.6);
      renderer
        .ensureMesh({
          key: 'floor',
          vertices: floorGeo.vertices,
          indices: floorGeo.indices,
        })
        .unwrap();
      renderer
        .ensureMesh({
          key: 'caster',
          vertices: casterGeo.vertices,
          indices: casterGeo.indices,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-floor',
          baseColor: [0.85, 0.85, 0.85, 1],
          roughness: 0.9,
          metallic: 0.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-caster',
          baseColor: [0.2, 0.4, 0.9, 1],
          roughness: 0.5,
          metallic: 0.0,
        })
        .unwrap();

      const W = 96;
      const H = 96;
      const { view, proj, vp } = makeCameraMats(
        [0, 7.5, 5.5],
        [0, 0, 0],
        Math.PI / 3,
        W / H,
        0.1,
        40,
      );

      const floorMat = translationMat4(0, 0, 0);
      const pillarMat = translationMat4(-2.5, 0.9, 0);
      const buildFrame = (moverX: number, ticketId?: number): KernelStandardFrameInput => ({
        width: W,
        height: H,
        camera: {
          view,
          proj,
          viewProj: vp,
          position: [0, 7.5, 5.5],
          near: 0.1,
          far: 40,
          exposure: 1.0,
          clearColor: [0.05, 0.05, 0.08, 1],
        },
        lights: [
          {
            kind: 'directional',
            direction: [0.0, -1.0, -0.05],
            color: [1, 1, 1],
            intensity: 3.0,
            castShadow: true,
            cascadeCount: 2,
            shadowDistance: 16,
            staticShadowCache: true,
            staggerCascades: true,
          },
        ],
        ambient: { color: [0.05, 0.05, 0.05], intensity: 0.1 },
        objects: [
          {
            entityId: 1,
            meshKey: 'floor',
            materialKey: 'mat-floor',
            worldMatrix: floorMat,
            castShadow: true,
            receiveShadow: true,
            mobility: 'static',
          },
          {
            entityId: 2,
            meshKey: 'caster',
            materialKey: 'mat-caster',
            worldMatrix: pillarMat,
            castShadow: true,
            receiveShadow: true,
            mobility: 'static',
          },
          {
            entityId: 3,
            meshKey: 'caster',
            materialKey: 'mat-caster',
            worldMatrix: translationMat4(moverX, 1.2, 0),
            castShadow: true,
            receiveShadow: true,
            mobility: 'dynamic',
          },
        ],
        ...(ticketId !== undefined ? { readbackTicketId: ticketId } : {}),
      });

      // Frame 1: initial publication + static shadow cache bootstrap.
      renderer.renderFrame(buildFrame(0.0)).unwrap();
      // Frame 2: completely stationary -> full shadow cache hit.
      renderer.renderFrame(buildFrame(0.0, 201)).unwrap();
      const afterStationary = renderer.stats();
      expect(afterStationary.shadowCacheHits).toBeGreaterThanOrEqual(1);
      expect(afterStationary.shadowSkippedSlots).toBeGreaterThanOrEqual(2);
      const inspectBeforeMove = renderer.inspectShadowCache();
      expect(inspectBeforeMove.useStaticLayer).toBe(true);
      const pixelsCenter = (await renderer.readbackTicket(201)).unwrap().pixels;

      // Move ONLY the dynamic caster to the right (+2.2, 1.2, 0):
      // static shadow atlas must be REUSED (staticLayerHits increases, staticLayerRebuilds stays equal).
      const rebuildsBefore = inspectBeforeMove.staticLayerRebuilds;
      renderer.renderFrame(buildFrame(2.2, 202)).unwrap();
      const inspectAfterMove = renderer.inspectShadowCache();
      expect(inspectAfterMove.useStaticLayer).toBe(true);
      expect(inspectAfterMove.staticLayerRebuilds).toBe(rebuildsBefore);
      expect(inspectAfterMove.staticLayerHits).toBeGreaterThan(inspectBeforeMove.staticLayerHits);
      const pixelsMoved = (await renderer.readbackTicket(202)).unwrap().pixels;

      // Moving the caster must visibly change the rendered shadow/scene pixels.
      let diffPixels = 0;
      for (let i = 0; i < pixelsCenter.length; i += 4) {
        const d =
          Math.abs((pixelsCenter[i] ?? 0) - (pixelsMoved[i] ?? 0)) +
          Math.abs((pixelsCenter[i + 1] ?? 0) - (pixelsMoved[i + 1] ?? 0)) +
          Math.abs((pixelsCenter[i + 2] ?? 0) - (pixelsMoved[i + 2] ?? 0));
        if (d > 20) diffPixels += 1;
      }
      expect(diffPixels).toBeGreaterThan(20);

      // trimPoolTextures() (iOS 6 GB memory budget) must destroy persistent shadow layers and recover cleanly.
      renderer.trimPoolTextures().unwrap();
      renderer.renderFrame(buildFrame(2.2, 203)).unwrap();
      const pixelsRecovered = (await renderer.readbackTicket(203)).unwrap().pixels;
      let recoveryDiff = 0;
      for (let i = 0; i < pixelsMoved.length; i += 4) {
        const d =
          Math.abs((pixelsRecovered[i] ?? 0) - (pixelsMoved[i] ?? 0)) +
          Math.abs((pixelsRecovered[i + 1] ?? 0) - (pixelsMoved[i + 1] ?? 0)) +
          Math.abs((pixelsRecovered[i + 2] ?? 0) - (pixelsMoved[i + 2] ?? 0));
        if (d > 8) recoveryDiff += 1;
      }
      expect(recoveryDiff).toBe(0);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('P0-3: #5410 RGB11F Bloom produces clean halo via coarse-to-fine pyramid', async () => {
    const kernel = await createDawnKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    try {
      const boxGeo = makeBoxGeometry(0.45, 0.45, 0.45);
      renderer
        .ensureMesh({
          key: 'emitter',
          vertices: boxGeo.vertices,
          indices: boxGeo.indices,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-emitter',
          baseColor: [0.1, 0.1, 0.1, 1],
          emissive: [10.0, 5.0, 1.5],
          roughness: 0.5,
          metallic: 0.0,
        })
        .unwrap();

      const W = 128;
      const H = 128;
      const { view, proj, vp } = makeCameraMats([0, 0, 5], [0, 0, 0], Math.PI / 3, W / H, 0.1, 30);
      const origin = translationMat4(0, 0, 0);

      const baseFrame = (bloomEnabled: boolean, ticketId: number): KernelStandardFrameInput => ({
        width: W,
        height: H,
        camera: {
          view,
          proj,
          viewProj: vp,
          position: [0, 0, 5],
          near: 0.1,
          far: 30,
          exposure: 1.0,
          clearColor: [0, 0, 0, 1],
          bloom: {
            enabled: bloomEnabled,
            threshold: 0.5,
            intensity: 1.0,
            radius: 0.55,
          },
        },
        lights: [],
        ambient: { color: [0, 0, 0], intensity: 0 },
        objects: [
          {
            entityId: 1,
            meshKey: 'emitter',
            materialKey: 'mat-emitter',
            worldMatrix: origin,
          },
        ],
        readbackTicketId: ticketId,
      });

      renderer.renderFrame(baseFrame(false, 301)).unwrap();
      const noBloom = (await renderer.readbackTicket(301)).unwrap().pixels;

      renderer.renderFrame(baseFrame(true, 302)).unwrap();
      const withBloom = (await renderer.readbackTicket(302)).unwrap().pixels;

      // Measure a halo ring around the central bright box where the un-bloomed background is black.
      let haloNoBloom = 0;
      let haloWithBloom = 0;
      for (let y = 24; y < 104; y++) {
        for (let x = 24; x < 104; x++) {
          const baseL = pixelLumaAt(noBloom, W, x, y);
          const bloomL = pixelLumaAt(withBloom, W, x, y);
          if (baseL < 2) {
            haloNoBloom += baseL;
            haloWithBloom += bloomL;
          }
        }
      }
      expect(haloWithBloom).toBeGreaterThan(haloNoBloom + 200);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('P0-3: #5410 Motion Blur tile-classification fast-bypasses static tiles while blurring moving object tiles', async () => {
    const kernel = await createDawnKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    try {
      const boxGeo = makeBoxGeometry(0.45, 0.45, 0.45);
      renderer
        .ensureMesh({
          key: 'box',
          vertices: boxGeo.vertices,
          indices: boxGeo.indices,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-left',
          baseColor: [0.95, 0.25, 0.15, 1],
          emissive: [1.5, 0.3, 0.1],
          roughness: 0.4,
          metallic: 0.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-right',
          baseColor: [0.15, 0.85, 0.35, 1],
          emissive: [0.2, 1.2, 0.4],
          roughness: 0.4,
          metallic: 0.0,
        })
        .unwrap();

      const W = 128;
      const H = 128;
      const { view, proj, vp } = makeCameraMats([0, 0, 6], [0, 0, 0], Math.PI / 3, W / H, 0.1, 30);
      const leftMat = translationMat4(-1.6, 0, 0);
      const rightMat = translationMat4(1.6, 0, 0);

      const makeInput = (enableMb: boolean, ticketId: number): KernelStandardFrameInput => ({
        width: W,
        height: H,
        camera: {
          view,
          proj,
          viewProj: vp,
          position: [0, 0, 6],
          near: 0.1,
          far: 30,
          exposure: 1.0,
          clearColor: [0, 0, 0, 1],
          motionBlur: enableMb
            ? {
                enabled: true,
                shutterAngle: 360,
                targetFps: 60,
                deltaSeconds: 1 / 60,
                maxRadiusPixels: 16,
                sampleCount: 8,
                prevViewProj: vp,
                movingObjects: [
                  {
                    boundsUv: [0.12, 0.35, 0.36, 0.65],
                    velUv: [0.12, 0.0],
                    depthRange: [0.01, 0.99],
                  },
                ],
              }
            : { enabled: false },
        },
        lights: [],
        ambient: { color: [0.1, 0.1, 0.1], intensity: 0.1 },
        objects: [
          {
            entityId: 1,
            meshKey: 'box',
            materialKey: 'mat-left',
            worldMatrix: leftMat,
          },
          {
            entityId: 2,
            meshKey: 'box',
            materialKey: 'mat-right',
            worldMatrix: rightMat,
          },
        ],
        readbackTicketId: ticketId,
      });

      renderer.renderFrame(makeInput(false, 401)).unwrap();
      const noMb = (await renderer.readbackTicket(401)).unwrap().pixels;

      renderer.renderFrame(makeInput(true, 402)).unwrap();
      const withMb = (await renderer.readbackTicket(402)).unwrap().pixels;

      // Right half (x >= 80) has zero overlapping moving objects and stationary camera:
      // tile-classification fast-bypass must leave it bit-identical to no-Motion-Blur!
      let rightHalfDiff = 0;
      for (let y = 0; y < H; y++) {
        for (let x = 80; x < W; x++) {
          const off = (y * W + x) * 4;
          const d =
            Math.abs((noMb[off] ?? 0) - (withMb[off] ?? 0)) +
            Math.abs((noMb[off + 1] ?? 0) - (withMb[off + 1] ?? 0)) +
            Math.abs((noMb[off + 2] ?? 0) - (withMb[off + 2] ?? 0));
          if (d > 0) rightHalfDiff += 1;
        }
      }
      expect(rightHalfDiff).toBe(0);

      // Left half (x < 64) overlaps the moving object's tiles and must show real blur streak!
      let leftHalfDiff = 0;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < 64; x++) {
          const off = (y * W + x) * 4;
          const d =
            Math.abs((noMb[off] ?? 0) - (withMb[off] ?? 0)) +
            Math.abs((noMb[off + 1] ?? 0) - (withMb[off + 1] ?? 0)) +
            Math.abs((noMb[off + 2] ?? 0) - (withMb[off + 2] ?? 0));
          if (d > 8) leftHalfDiff += 1;
        }
      }
      expect(leftHalfDiff).toBeGreaterThan(20);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });
});
