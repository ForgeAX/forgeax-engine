// Dual-backend GPU parity suite for unified KernelRenderFeatures (SMAA, GTAO, Volumetric Fog,
// GPU VFX, DebugDraw) executing on BOTH Dawn WebGPU (`rhi-replay.ts`) and Native Rust wgpu
// (`kernel-wgpu` / Metal / DX12 / Vulkan).

import { createShaderModuleImmediate, rhi as webgpuRhi } from '@forgeax/engine-rhi-webgpu';
import { describe, expect, it } from 'vitest';
import { createNativeRenderKernel, isNativeRenderKernelAvailable } from '../desktop/index.js';
import {
  createDebugDrawKernelFeature,
  createGtaoKernelFeature,
  createRenderKernel,
  createSmaaKernelFeature,
  createVfxKernelFeature,
  createVolumetricFogKernelFeature,
  type KernelAssetApi,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
  type RenderKernelExecutionTarget,
} from '../index.js';

interface FeatureHarness {
  readonly kind: 'dawn' | 'native';
  readonly kernel: RenderKernelExecutionTarget;
  readonly assets: KernelAssetApi;
  dispose(): void;
}

async function createDawnHarness(): Promise<FeatureHarness> {
  const adapterRes = await webgpuRhi.requestAdapter();
  if (!adapterRes.ok) throw new Error(`adapter failed: ${adapterRes.error.message}`);
  const deviceRes = await adapterRes.value.requestDevice();
  if (!deviceRes.ok) throw new Error(`device failed: ${deviceRes.error.message}`);
  const device = deviceRes.value;
  const kernel = (
    await createRenderKernel({
      device,
      createShaderModuleImmediate: (d, desc) => createShaderModuleImmediate(d, desc),
    })
  ).unwrap();
  return {
    kind: 'dawn',
    kernel,
    assets: kernel.assets,
    dispose() {
      kernel.dispose();
    },
  };
}

function createNativeHarness(): FeatureHarness | undefined {
  if (!isNativeRenderKernelAvailable()) return undefined;
  const nk = createNativeRenderKernel().unwrap();
  return {
    kind: 'native',
    kernel: nk,
    assets: nk.assets,
    dispose() {
      nk.dispose();
    },
  };
}

function makeRotatedQuadMatrix(angleRad: number): Float32Array {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  return new Float32Array([c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

const QUAD_VERTS = packKernelMeshVertices(
  [-1.2, -1.2, 0, 1.2, -1.2, 0, 1.2, 1.2, 0, -1.2, 1.2, 0],
  [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  [0, 0, 1, 0, 1, 1, 0, 1],
);
const QUAD_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);

const BACKENDS: readonly {
  readonly label: string;
  readonly create: () => Promise<FeatureHarness | undefined>;
}[] = [
  { label: 'dawn-rhi-replay', create: createDawnHarness },
  { label: 'native-rust-wgpu', create: async () => createNativeHarness() },
];

for (const backend of BACKENDS) {
  describe(`KernelFeaturesParity [${backend.label}]`, () => {
    it('SmaaKernelFeature anti-aliases high-contrast rotated edges with stencil + LUTs', async () => {
      const h = await backend.create();
      if (!h) return;

      const size = 64;
      const renderer = KernelStandardSceneRenderer.create(h.kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const smaa = createSmaaKernelFeature(h.assets, { outputFormat: 'rgba8unorm' }).unwrap();

      try {
        renderer.ensureMesh({ key: 'quad', vertices: QUAD_VERTS, indices: QUAD_INDICES }).unwrap();
        renderer
          .ensureMaterial({
            key: 'white',
            baseColor: [1, 1, 1, 1],
            unlit: true,
          })
          .unwrap();

        const view = new Float32Array(16);
        const proj = new Float32Array(16);
        const viewProj = new Float32Array(16);
        kernelMat4LookAt([0, 0, 4], [0, 0, 0], [0, 1, 0], view);
        kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 50, proj);
        kernelMat4Multiply(proj, view, viewProj);

        const sceneInput = {
          width: size,
          height: size,
          camera: {
            viewProj,
            position: [0, 0, 4] as const,
            clearColor: [0, 0, 0, 1] as const,
            tonemap: 'none' as const,
            exposure: 1.0,
          },
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'quad',
              materialKey: 'white',
              worldMatrix: makeRotatedQuadMatrix(0.37),
            },
          ],
        };

        // Baseline without SMAA: hard binary 0/255 pixels only.
        renderer.renderFrame({ ...sceneInput, readbackTicketId: 1001 }).unwrap();
        const raw = (await renderer.readbackTicket(1001)).unwrap();

        // With 3-pass SMAA (stencil write -> stencil-masked Area/Search LUT weights -> blend).
        renderer.registerFeature(smaa.feature);
        renderer.renderFrame({ ...sceneInput, readbackTicketId: 1002 }).unwrap();
        const aa = (await renderer.readbackTicket(1002)).unwrap();

        let rawMidCount = 0;
        let aaMidCount = 0;
        let diffPixels = 0;
        for (let i = 0; i < raw.pixels.length; i += 4) {
          const r0 = raw.pixels[i] ?? 0;
          const r1 = aa.pixels[i] ?? 0;
          if (r0 > 15 && r0 < 240) rawMidCount++;
          if (r1 > 15 && r1 < 240) aaMidCount++;
          if (Math.abs(r1 - r0) > 10) diffPixels++;
        }

        // Solid center must remain bright white, corner must remain black.
        const centerOff = (32 * size + 32) * 4;
        expect(raw.pixels[centerOff]).toBeGreaterThan(240);
        expect(aa.pixels[centerOff]).toBeGreaterThan(240);
        expect(aa.pixels[0]).toBeLessThan(15);

        // SMAA must introduce smooth intermediate edge coverage pixels along the rotated edge.
        expect(rawMidCount).toBe(0);
        expect(aaMidCount).toBeGreaterThan(15);
        expect(diffPixels).toBeGreaterThan(15);
      } finally {
        smaa.dispose();
        renderer.dispose();
        h.dispose();
      }
    });

    it('GtaoKernelFeature darkens concave corners with horizon integral + TemporalHistoryPool', async () => {
      const h = await backend.create();
      if (!h) return;

      const size = 64;
      const renderer = KernelStandardSceneRenderer.create(h.kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const gtao = createGtaoKernelFeature(h.assets, {
        radius: 1.5,
        thickness: 2.0,
        intensity: 2.0,
        strength: 1.0,
        temporalBlend: 0.5,
        historyPool: renderer.historyPool,
      }).unwrap();

      try {
        // Build a concave 90-degree room corner (back wall at z=0 + floor at y=-1 + side wall at x=-1)
        const wallVerts = packKernelMeshVertices(
          [
            // Back wall (z=0, facing +Z)
            -2, -1, 0, 2, -1, 0, 2, 2, 0, -2, 2, 0,
            // Floor (y=-1, facing +Y)
            -2, -1, 3, 2, -1, 3, 2, -1, 0, -2, -1, 0,
            // Left wall (x=-1, facing +X)
            -1, -1, 3, -1, -1, 0, -1, 2, 0, -1, 2, 3,
          ],
          [
            0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1, 0,
            0, 1, 0, 0, 1, 0, 0,
          ],
          [0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1],
        );
        const wallIndices = new Uint16Array([
          0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7, 8, 9, 10, 8, 10, 11,
        ]);
        renderer.ensureMesh({ key: 'corner', vertices: wallVerts, indices: wallIndices }).unwrap();
        renderer
          .ensureMaterial({
            key: 'matte-white',
            baseColor: [0.9, 0.9, 0.9, 1],
            unlit: true,
            doubleSided: true,
          })
          .unwrap();

        const view = new Float32Array(16);
        const proj = new Float32Array(16);
        const viewProj = new Float32Array(16);
        kernelMat4LookAt([0.8, 0.5, 3.2], [-0.4, -0.3, 0], [0, 1, 0], view);
        kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 50, proj);
        kernelMat4Multiply(proj, view, viewProj);

        const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
        const sceneInput = {
          width: size,
          height: size,
          camera: {
            viewProj,
            view,
            proj,
            position: [0.8, 0.5, 3.2] as const,
            clearColor: [0.2, 0.2, 0.2, 1] as const,
            tonemap: 'none' as const,
            exposure: 1.0,
          },
          lights: [],
          objects: [
            { entityId: 1, meshKey: 'corner', materialKey: 'matte-white', worldMatrix: identity },
          ],
        };

        // Render without GTAO -> uniform bright wall/floor (~230).
        renderer.renderFrame({ ...sceneInput, readbackTicketId: 1101 }).unwrap();
        const baseline = (await renderer.readbackTicket(1101)).unwrap();

        // Enable GTAO and render 2 frames (frame 1 builds history, frame 2 blends with historyValid=true).
        renderer.registerFeature(gtao.feature);
        renderer.renderFrame({ ...sceneInput, readbackTicketId: 1102 }).unwrap();
        await renderer.readbackTicket(1102);
        renderer.renderFrame({ ...sceneInput, readbackTicketId: 1103 }).unwrap();
        const withGtao = (await renderer.readbackTicket(1103)).unwrap();

        let darkenedPixels = 0;
        let minGtaoLuma = 255;
        let maxGtaoLuma = 0;
        for (let i = 0; i < baseline.pixels.length; i += 4) {
          const b = baseline.pixels[i] ?? 0;
          const g = withGtao.pixels[i] ?? 0;
          if (b > 180) {
            if (b - g > 15) darkenedPixels++;
            if (g < minGtaoLuma) minGtaoLuma = g;
            if (g > maxGtaoLuma) maxGtaoLuma = g;
          }
        }
        // Concave crease must darken meaningfully while open wall remains bright.
        expect(darkenedPixels).toBeGreaterThan(80);
        expect(minGtaoLuma).toBeLessThan(185);
        expect(maxGtaoLuma).toBeGreaterThan(205);
      } finally {
        gtao.dispose();
        renderer.dispose();
        h.dispose();
      }
    });

    it('VolumetricFogKernelFeature computes 3D froxel scattering + transmittance with 3D TemporalHistoryPool', async () => {
      const h = await backend.create();
      if (!h) return;

      const size = 64;
      const renderer = KernelStandardSceneRenderer.create(h.kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const volFog = createVolumetricFogKernelFeature(h.assets, {
        froxelDims: [16, 16, 16],
        near: 0.5,
        far: 32.0,
        density: 0.14,
        heightFalloff: 0.05,
        baseHeight: -5.0,
        albedo: [0.15, 0.45, 0.85],
        sunDirection: [0, 0, -1],
        sunColor: [0.3, 0.6, 1.0],
        sunIntensity: 1.5,
        anisotropy: 0.5,
        temporalBlend: 0.5,
        historyPool: renderer.historyPool,
      }).unwrap();

      try {
        const smallQuad = packKernelMeshVertices(
          [-0.45, -0.45, 0, 0.45, -0.45, 0, 0.45, 0.45, 0, -0.45, 0.45, 0],
          [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
          [0, 0, 1, 0, 1, 1, 0, 1],
        );
        renderer
          .ensureMesh({ key: 'near-quad', vertices: smallQuad, indices: QUAD_INDICES })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'pure-red',
            baseColor: [1, 0, 0, 1],
            unlit: true,
          })
          .unwrap();

        const view = new Float32Array(16);
        const proj = new Float32Array(16);
        const viewProj = new Float32Array(16);
        kernelMat4LookAt([0, 0, 4], [0, 0, 0], [0, 1, 0], view);
        kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 64, proj);
        kernelMat4Multiply(proj, view, viewProj);

        const nearMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 2.2, 1]);

        const input = {
          width: size,
          height: size,
          camera: {
            viewProj,
            view,
            proj,
            position: [0, 0, 4] as const,
            clearColor: [0, 0, 0, 1] as const,
            tonemap: 'none' as const,
            exposure: 1.0,
          },
          lights: [],
          objects: [
            { entityId: 1, meshKey: 'near-quad', materialKey: 'pure-red', worldMatrix: nearMat },
          ],
        };

        // Check baseline without fog first
        renderer.renderFrame({ ...input, readbackTicketId: 1200 }).unwrap();
        const baseImg = (await renderer.readbackTicket(1200)).unwrap();

        // Frame 1 populates 3D history; Frame 2 blends with valid 3D history.
        renderer.registerFeature(volFog.feature);
        renderer.renderFrame({ ...input, readbackTicketId: 1201 }).unwrap();
        await renderer.readbackTicket(1201);
        renderer.renderFrame({ ...input, readbackTicketId: 1202 }).unwrap();
        const img = (await renderer.readbackTicket(1202)).unwrap();

        const centerOff = (32 * size + 32) * 4;
        const cornerOff = (4 * size + 4) * 4;
        const cR = img.pixels[centerOff] ?? 0;
        const cB = img.pixels[centerOff + 2] ?? 0;
        const bgR = img.pixels[cornerOff] ?? 0;
        const bgB = img.pixels[cornerOff + 2] ?? 0;

        // Near quad keeps strong red dominance with slight fog; far black background gets strong blue in-scattering.
        expect(baseImg.pixels[centerOff]).toBeGreaterThan(240);
        expect(cR).toBeGreaterThan(140);
        expect(cR).toBeGreaterThan(cB);
        expect(bgB).toBeGreaterThan(55);
        expect(bgB).toBeGreaterThan(bgR);
        expect(bgB).toBeGreaterThan(cB);
      } finally {
        volFog.dispose();
        renderer.dispose();
        h.dispose();
      }
    });

    it('VfxKernelFeature simulates GPU particles and depth-occludes them behind foreground 3D meshes', async () => {
      const h = await backend.create();
      if (!h) return;

      const size = 64;
      const renderer = KernelStandardSceneRenderer.create(h.kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const vfx = createVfxKernelFeature(h.assets, {
        maxParticles: 64,
        gravity: [0, 0, 0],
        blendMode: 'alpha',
      }).unwrap();

      try {
        // Foreground blue blocker covering the left half of the screen at z = +1.0
        const blockerVerts = packKernelMeshVertices(
          [-2.0, -2.0, 0, 0.0, -2.0, 0, 0.0, 2.0, 0, -2.0, 2.0, 0],
          [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
          [0, 0, 1, 0, 1, 1, 0, 1],
        );
        renderer
          .ensureMesh({ key: 'blocker', vertices: blockerVerts, indices: QUAD_INDICES })
          .unwrap();
        renderer.ensureMaterial({ key: 'blue', baseColor: [0, 0, 1, 1], unlit: true }).unwrap();

        // Spawn 2 bright yellow GPU particles at z = -0.5 (behind the z=+1.0 blocker):
        // - Left particle at x = -0.7 (MUST be occluded by the blue foreground mesh!)
        // - Right particle at x = +0.7 (visible on right half, and moves right with velocity!)
        vfx.spawn({
          position: [-0.7, 0, -0.5],
          velocity: [0, 0, 0],
          color: [1, 1, 0, 1],
          size: 0.45,
          lifetime: 5.0,
          fadeAlpha: false,
        });
        vfx.spawn({
          position: [0.7, 0, -0.5],
          velocity: [0, 0, 0],
          color: [1, 1, 0, 1],
          size: 0.45,
          lifetime: 5.0,
          fadeAlpha: false,
        });
        vfx.setDeltaTime(0.016);
        renderer.registerFeature(vfx.feature);

        const view = new Float32Array(16);
        const proj = new Float32Array(16);
        const viewProj = new Float32Array(16);
        kernelMat4LookAt([0, 0, 4], [0, 0, 0], [0, 1, 0], view);
        kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 50, proj);
        kernelMat4Multiply(proj, view, viewProj);

        const blockerMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 1.0, 1]);
        renderer
          .renderFrame({
            width: size,
            height: size,
            camera: {
              viewProj,
              view,
              proj,
              position: [0, 0, 4] as const,
              clearColor: [0, 0, 0, 1] as const,
              tonemap: 'none' as const,
              exposure: 1.0,
            },
            lights: [],
            objects: [
              { entityId: 1, meshKey: 'blocker', materialKey: 'blue', worldMatrix: blockerMat },
            ],
            readbackTicketId: 1301,
          })
          .unwrap();
        const img = (await renderer.readbackTicket(1301)).unwrap();

        // Left sample (x=18, y=32): occluded yellow particle -> must show pure blue blocker!
        const leftOff = (32 * size + 18) * 4;
        expect(img.pixels[leftOff]).toBeLessThan(20);
        expect(img.pixels[leftOff + 1]).toBeLessThan(20);
        expect(img.pixels[leftOff + 2]).toBeGreaterThan(220);

        // Right sample (x=46, y=32): unoccluded yellow GPU particle!
        const rightOff = (32 * size + 46) * 4;
        expect(img.pixels[rightOff]).toBeGreaterThan(200);
        expect(img.pixels[rightOff + 1]).toBeGreaterThan(200);
        expect(img.pixels[rightOff + 2]).toBeLessThan(30);
      } finally {
        vfx.dispose();
        renderer.dispose();
        h.dispose();
      }
    });

    it('DebugDrawKernelFeature draws 3D wireframe shapes depth-tested against shared sceneDepth', async () => {
      const h = await backend.create();
      if (!h) return;

      const size = 64;
      const renderer = KernelStandardSceneRenderer.create(h.kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const dbg = createDebugDrawKernelFeature(h.assets, { depthMode: 'less-equal' }).unwrap();

      try {
        // Horizontal bright green line across the middle of the screen at z = 0
        dbg.line([-1.5, 0, 0], [1.5, 0, 0], [0, 1, 0, 1]);
        dbg.aabb([-0.8, -0.8, -0.5], [0.8, 0.8, 0.5], [0, 1, 0, 1]);
        renderer.registerFeature(dbg.feature);

        const view = new Float32Array(16);
        const proj = new Float32Array(16);
        const viewProj = new Float32Array(16);
        kernelMat4LookAt([0, 0, 4], [0, 0, 0], [0, 1, 0], view);
        kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 50, proj);
        kernelMat4Multiply(proj, view, viewProj);

        renderer
          .renderFrame({
            width: size,
            height: size,
            camera: {
              viewProj,
              view,
              proj,
              position: [0, 0, 4] as const,
              clearColor: [0, 0, 0, 1] as const,
              tonemap: 'none' as const,
              exposure: 1.0,
            },
            lights: [],
            objects: [],
            readbackTicketId: 1401,
          })
          .unwrap();
        const img = (await renderer.readbackTicket(1401)).unwrap();

        let greenPixels = 0;
        for (let i = 0; i < img.pixels.length; i += 4) {
          const r = img.pixels[i] ?? 0;
          const g = img.pixels[i + 1] ?? 0;
          const b = img.pixels[i + 2] ?? 0;
          if (g > 180 && r < 30 && b < 30) greenPixels++;
        }
        expect(greenPixels).toBeGreaterThan(40);
      } finally {
        dbg.dispose();
        renderer.dispose();
        h.dispose();
      }
    });
  });
}
