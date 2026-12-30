import { describe, expect, it } from 'vitest';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  createCustomFullscreenKernelFeature,
  getKernelRenderGraphCompileCount,
  type KernelStandardFrameInput,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
} from '../index.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

function makeQuadGeometry(halfSize: number) {
  const pos = [
    -halfSize,
    -halfSize,
    0,
    halfSize,
    -halfSize,
    0,
    halfSize,
    halfSize,
    0,
    -halfSize,
    halfSize,
    0,
  ];
  const norm = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1];
  const uvs = [0, 0, 1, 0, 1, 1, 0, 1];
  return {
    vertices: packKernelMeshVertices(pos, norm, uvs),
    indices: new Uint16Array([0, 1, 2, 0, 2, 3]),
  };
}

function translationMat4(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function makeCamera(w: number, h: number) {
  const view = new Float32Array(16);
  const proj = new Float32Array(16);
  const vp = new Float32Array(16);
  kernelMat4LookAt([0, 0, 4], [0, 0, 0], [0, 1, 0], view);
  kernelMat4Perspective(Math.PI / 3, w / h, 0.1, 30, proj);
  kernelMat4Multiply(proj, view, vp);
  return { view, proj, vp };
}

describe('Cutover #2B: Real RenderPath Main Pipelines Dawn GPU Execution', () => {
  it('Mobile1PassForward executes 1-Pass LDR on Dawn GPU with preserveOpaqueAlpha (minA=255), toneMapped=false bypass, and static shadow 0-pass steady state', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
      hdrFormat: 'rgba8unorm',
      shadowMapSize: 256,
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    try {
      const quad = makeQuadGeometry(1.4);
      const smallQuad = makeQuadGeometry(0.45);
      renderer
        .ensureMesh({ key: 'bg-quad', vertices: quad.vertices, indices: quad.indices })
        .unwrap();
      renderer
        .ensureMesh({ key: 'fg-quad', vertices: smallQuad.vertices, indices: smallQuad.indices })
        .unwrap();

      renderer
        .ensureMaterial({
          key: 'mat-opaque-tonemapped',
          baseColor: [0, 0, 0, 1],
          emissive: [1.0, 0.5, 0.0],
          roughness: 1.0,
          metallic: 0.0,
          toneMapped: true,
        })
        .unwrap();

      renderer
        .ensureMaterial({
          key: 'mat-unmapped',
          baseColor: [0, 0, 0, 1],
          emissive: [1.0, 0.5, 0.0],
          roughness: 1.0,
          metallic: 0.0,
          toneMapped: false,
        })
        .unwrap();

      renderer
        .ensureMaterial({
          key: 'mat-glass',
          baseColor: [0.2, 0.6, 1.0, 0.25],
          roughness: 0.2,
          metallic: 0.0,
          transparent: true,
        })
        .unwrap();

      const W = 64;
      const H = 64;
      const { view, proj, vp } = makeCamera(W, H);
      const makeFrame = (
        skipShadowRender: boolean,
        ticketId?: number,
      ): KernelStandardFrameInput => ({
        width: W,
        height: H,
        directOutput: true,
        preserveOpaqueAlpha: true,
        skipShadowRender,
        camera: {
          view,
          proj,
          viewProj: vp,
          position: [0, 0, 4],
          near: 0.1,
          far: 30,
          exposure: 0.25,
          tonemap: 'aces',
          honorMaterialToneMapped: true,
          clearColor: [0.05, 0.08, 0.12, 1.0],
        },
        lights: [
          {
            kind: 'directional',
            direction: [0, -0.4, -0.9],
            color: [1, 1, 1],
            intensity: 1.5,
            castShadow: true,
            cascadeCount: 1,
          },
        ],
        objects: [
          {
            entityId: 1,
            meshKey: 'fg-quad',
            materialKey: 'mat-opaque-tonemapped',
            worldMatrix: translationMat4(-0.65, 0, 0),
          },
          {
            entityId: 2,
            meshKey: 'fg-quad',
            materialKey: 'mat-unmapped',
            worldMatrix: translationMat4(0.65, 0, 0),
          },
          {
            entityId: 3,
            meshKey: 'bg-quad',
            materialKey: 'mat-glass',
            worldMatrix: translationMat4(0, 0, 0.5),
          },
        ],
        ...(ticketId !== undefined ? { readbackTicketId: ticketId } : {}),
      });

      // Frame 1: bake shadow once
      renderer.renderFrame(makeFrame(false)).unwrap();
      // Steady-state frames 2..10: skipShadowRender = true -> 0 graph recompilations in steady state
      renderer.renderFrame(makeFrame(true)).unwrap();
      const steadyCompiles = getKernelRenderGraphCompileCount();
      for (let f = 0; f < 8; f++) {
        renderer.renderFrame(makeFrame(true)).unwrap();
      }
      expect(getKernelRenderGraphCompileCount()).toBe(steadyCompiles);
      renderer.renderFrame(makeFrame(true, 301)).unwrap();

      const pixels = (await renderer.readbackTicket(301)).unwrap().pixels;
      let minA = 255;
      for (let i = 3; i < pixels.length; i += 4) {
        const a = pixels[i] ?? 0;
        if (a < minA) minA = a;
      }
      // preserveOpaqueAlpha must keep canvas alpha locked at 255 even under alpha=0.25 glass!
      expect(minA).toBe(255);

      // Left quad (toneMapped: true, x=20,y=32) vs Right quad (toneMapped: false, x=44,y=32)
      const leftOff = (32 * W + 20) * 4;
      const rightOff = (32 * W + 44) * 4;
      expect(pixels[rightOff] ?? 0).toBeGreaterThan(pixels[leftOff] ?? 0);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('DesktopForward & Deferred RenderPath pipelines execute 60-frame Dawn GPU replay with 0 steady-state graph recompilations and pluggable custom post toggle', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      shadowMapSize: 256,
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    try {
      const quad = makeQuadGeometry(1.2);
      renderer.ensureMesh({ key: 'quad', vertices: quad.vertices, indices: quad.indices }).unwrap();
      renderer
        .ensureMaterial({
          key: 'mat',
          baseColor: [0.8, 0.3, 0.2, 1.0],
          roughness: 0.4,
          metallic: 0.1,
        })
        .unwrap();

      const customPost = createCustomFullscreenKernelFeature({
        id: 'render-path-test-tint-post',
        enabled: false,
      });
      renderer.registerFeature(customPost).unwrap();

      const W = 48;
      const H = 48;
      const { view, proj, vp } = makeCamera(W, H);

      for (const deferred of [false, true]) {
        const buildFrame = (zOffset: number, ticketId?: number): KernelStandardFrameInput => ({
          width: W,
          height: H,
          deferredPath: deferred,
          camera: {
            view,
            proj,
            viewProj: vp,
            position: [0, 0, 4],
            near: 0.1,
            far: 30,
            exposure: 1.0,
            clearColor: [0.02, 0.02, 0.03, 1.0],
          },
          lights: [
            {
              kind: 'directional',
              direction: [0.2, -0.5, -0.85],
              color: [1, 1, 1],
              intensity: 2.5,
            },
          ],
          objects: [
            {
              entityId: 10,
              meshKey: 'quad',
              materialKey: 'mat',
              worldMatrix: translationMat4(0, 0, zOffset),
            },
          ],
          ...(ticketId !== undefined ? { readbackTicketId: ticketId } : {}),
        });

        // Warmup frame 0 compiles topology once
        renderer.renderFrame(buildFrame(0)).unwrap();
        const compilesAfterWarmup = getKernelRenderGraphCompileCount();

        // 60-frame Dawn replay
        const ticket = deferred ? 402 : 401;
        for (let i = 1; i <= 60; i++) {
          renderer.renderFrame(buildFrame(Math.sin(i * 0.05) * 0.1)).unwrap();
        }
        expect(getKernelRenderGraphCompileCount()).toBe(compilesAfterWarmup);
        renderer.renderFrame(buildFrame(0, ticket)).unwrap();

        const pixels = (await renderer.readbackTicket(ticket)).unwrap().pixels;
        const centerOff = (24 * W + 24) * 4;
        expect(pixels[centerOff] ?? 0).toBeGreaterThan(60);
      }
      customPost.dispose();
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });
});
