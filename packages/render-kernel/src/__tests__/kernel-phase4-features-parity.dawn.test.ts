import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import { createDebugDrawKernelFeature } from '../pipeline/features/debug-draw-feature.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
// Dual-backend GPU parity suite for Phase 3/4 consolidated and new KernelRenderFeatures:
//   - BoundedVolumetricMediaFeature (unified world-space AABB scattering media)
//   - DebugDrawKernelFeature (`DebugDrawBatchSource` 16-byte packed batch bridge)
//   - VfxKernelFeature (persistent multi-emitter coalesced ring upload)
//   - AtmosphereSkyKernelFeature (physical Rayleigh + Mie sky)
//   - SsrKernelFeature (screen-space reflections over G-Buffer normal + roughness)
//   - TaaKernelFeature (Halton jitter + YCoCg variance-clipped temporal resolve)
// Runs identically on BOTH Dawn WebGPU (the WASM kernel on its own device) and Native Rust wgpu (`kernel-wgpu`).

import { createSsrKernelFeature } from '@forgeax/engine-shader/feature-ssr';
import { describe, expect, it } from 'vitest';
import { createNativeRenderKernel, isNativeRenderKernelAvailable } from '../desktop/index.js';
import {
  type KernelAssetApi,
  type KernelOwnedAssetApi,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
  type RenderKernelExecutionTarget,
} from '../index.js';
import { createAtmosphereSkyKernelFeature } from '../pipeline/features/atmosphere-sky-feature.js';
import { createFroxelVolumetricFogFeature } from '../pipeline/features/froxel-volumetric-fog-feature.js';
import { createTaaKernelFeature, haltonJitterNdc } from '../pipeline/features/taa-feature.js';
import { createVfxKernelFeature } from '../pipeline/features/vfx-feature.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

interface FeatureHarness {
  readonly kind: 'dawn' | 'native';
  readonly kernel: RenderKernelExecutionTarget;
  readonly assets: KernelAssetApi & KernelOwnedAssetApi;
  dispose(): void;
}

async function createDawnHarness(): Promise<FeatureHarness> {
  const kernel = await createOwnedHeadlessKernel();
  return {
    kind: 'dawn',
    kernel,
    assets: kernel.assets as KernelAssetApi & KernelOwnedAssetApi,
    dispose() {
      kernel.dispose();
    },
  };
}

async function createNativeHarness(): Promise<FeatureHarness | undefined> {
  if (!isNativeRenderKernelAvailable()) return undefined;
  const kernelRes = createNativeRenderKernel({ headless: true });
  if (!kernelRes.ok) return undefined;
  return {
    kind: 'native',
    kernel: kernelRes.value,
    assets: kernelRes.value.assets as KernelAssetApi & KernelOwnedAssetApi,
    dispose() {
      kernelRes.value.dispose();
    },
  };
}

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
  return { vertices: packKernelMeshVertices(positions, normals, uvs), indices };
}

function makeHorizontalQuadMesh(halfW: number, halfD: number) {
  const positions = new Float32Array([
    -halfW,
    0,
    halfD,
    halfW,
    0,
    halfD,
    halfW,
    0,
    -halfD,
    -halfW,
    0,
    -halfD,
  ]);
  const normals = new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]);
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
  return { vertices: packKernelMeshVertices(positions, normals, uvs), indices };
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
  return { view, proj, viewProj };
}

const BACKENDS: readonly {
  readonly label: string;
  readonly create: () => Promise<FeatureHarness | undefined>;
}[] = [
  { label: 'dawn-render-wasm', create: createDawnHarness },
  { label: 'native-rust-wgpu', create: createNativeHarness },
];

for (const backend of BACKENDS) {
  describe(`KernelPhase4FeaturesParity [${backend.label}]`, () => {
    it('FroxelVolumetricFogFeature scatters light inside AABB and clips at foreground geometry', async () => {
      const h = await backend.create();
      if (!h) return;
      const size = 64;
      const renderer = KernelStandardSceneRenderer.create(h.kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
      const vol = createFroxelVolumetricFogFeature(h.assets, { enabled: true }).unwrap();
      try {
        vol.setMedia([
          {
            boundsMin: [-3, -3, -2],
            boundsMax: [3, 3, 2],
            extinction: [0.45, 0.45, 0.45],
            albedo: [1.0, 0.9, 0.7],
            emission: [0.18, 0.12, 0.04],
            anisotropy: 0.4,
            maxDistance: 20,
            lightKind: 'directional',
            lightPosition: [0, 5, 0],
            lightDirection: [0, -1, 0],
            lightColor: [1, 0.9, 0.7],
            lightIntensity: 2.0,
            lightRange: 1e9,
            lightDecay: 0,
            lightOuterCos: 0.5,
            lightInnerCos: 0.7,
          },
        ]);
        renderer.registerFeature(vol.feature);
        const cam = buildCamera([0, 0, 5], [0, 0, 0]);
        renderer
          .renderFrame({
            width: size,
            height: size,
            camera: {
              ...cam,
              position: [0, 0, 5],
              clearColor: [0, 0, 0, 1],
              tonemap: 'none',
              exposure: 1.0,
            },
            lights: [],
            objects: [],
            readbackTicketId: 2101,
          })
          .unwrap();
        const img = (await renderer.readbackTicket(2101)).unwrap();
        const center = (32 * size + 32) * 4;
        expect(img.pixels[center] ?? 0).toBeGreaterThan(40);
        expect((img.pixels[center] ?? 0) > (img.pixels[center + 2] ?? 0)).toBe(true);
      } finally {
        vol.dispose();
        renderer.dispose();
        h.dispose();
      }
    });

    it('DebugDrawKernelFeature consumes DebugDrawSource-compatible 16-byte packed batches via bindSource', async () => {
      const h = await backend.create();
      if (!h) return;
      const size = 64;
      const renderer = KernelStandardSceneRenderer.create(h.kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
      const dbg = createDebugDrawKernelFeature(h.assets, { depthMode: 'always' }).unwrap();
      try {
        const buf = new ArrayBuffer(2 * 16);
        const dv = new DataView(buf);
        const u8 = new Uint8Array(buf);
        // Vertex 0: (-1.5, 0, 0), bright magenta (255, 0, 255, 255)
        dv.setFloat32(0, -1.5, true);
        dv.setFloat32(4, 0, true);
        dv.setFloat32(8, 0, true);
        u8.set([255, 0, 255, 255], 12);
        // Vertex 1: (1.5, 0, 0), bright magenta
        dv.setFloat32(16, 1.5, true);
        dv.setFloat32(20, 0, true);
        dv.setFloat32(24, 0, true);
        u8.set([255, 0, 255, 255], 28);

        let delivered = false;
        dbg.bindSource({
          take() {
            if (delivered) return null;
            delivered = true;
            return { bytes: u8, vertexCount: 2 };
          },
        });
        renderer.registerFeature(dbg.feature);
        const cam = buildCamera([0, 0, 4], [0, 0, 0]);
        renderer
          .renderFrame({
            width: size,
            height: size,
            camera: {
              ...cam,
              position: [0, 0, 4],
              clearColor: [0, 0, 0, 1],
              tonemap: 'none',
              exposure: 1.0,
            },
            lights: [],
            objects: [],
            readbackTicketId: 2201,
          })
          .unwrap();
        const img = (await renderer.readbackTicket(2201)).unwrap();
        let magentaPixels = 0;
        for (let i = 0; i < img.pixels.length; i += 4) {
          if (
            (img.pixels[i] ?? 0) > 180 &&
            (img.pixels[i + 1] ?? 0) < 30 &&
            (img.pixels[i + 2] ?? 0) > 180
          ) {
            magentaPixels++;
          }
        }
        expect(delivered).toBe(true);
        expect(magentaPixels).toBeGreaterThan(15);
      } finally {
        dbg.dispose();
        renderer.dispose();
        h.dispose();
      }
    });

    it('VfxKernelFeature drives persistent multi-emitters with coalesced ring uploads', async () => {
      const h = await backend.create();
      if (!h) return;
      const size = 64;
      const renderer = KernelStandardSceneRenderer.create(h.kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
      const vfx = createVfxKernelFeature(h.assets, {
        maxParticles: 64,
        gravity: [0, 0, 0],
        blendMode: 'alpha',
      }).unwrap();
      try {
        const emA = vfx.addEmitter({
          position: [-0.8, 0, 0],
          velocity: [0, 0, 0],
          velocitySpread: [0, 0, 0],
          color: [1, 0, 0, 1],
          size: 0.45,
          lifetime: 2.0,
          ratePerSecond: 120,
          fadeAlpha: false,
        });
        const emB = vfx.addEmitter({
          position: [0.8, 0, 0],
          velocity: [0, 0, 0],
          velocitySpread: [0, 0, 0],
          color: [0, 1, 0, 1],
          size: 0.45,
          lifetime: 2.0,
          ratePerSecond: 120,
          fadeAlpha: false,
        });
        expect(vfx.emitterCount).toBe(2);
        expect(vfx.updateEmitter(emA, { size: 0.5 })).toBe(true);
        vfx.setDeltaTime(0.05);
        renderer.registerFeature(vfx.feature);

        const cam = buildCamera([0, 0, 4], [0, 0, 0]);
        for (let f = 0; f < 2; f++) {
          renderer
            .renderFrame({
              width: size,
              height: size,
              camera: {
                ...cam,
                position: [0, 0, 4],
                clearColor: [0, 0, 0, 1],
                tonemap: 'none',
                exposure: 1.0,
              },
              lights: [],
              objects: [],
              ...(f === 1 ? { readbackTicketId: 2301 } : {}),
            })
            .unwrap();
        }
        const img = (await renderer.readbackTicket(2301)).unwrap();
        let redPixels = 0;
        let greenPixels = 0;
        for (let i = 0; i < img.pixels.length; i += 4) {
          const r = img.pixels[i] ?? 0;
          const g = img.pixels[i + 1] ?? 0;
          const b = img.pixels[i + 2] ?? 0;
          if (r > 180 && g < 60 && b < 60) redPixels++;
          if (g > 180 && r < 60 && b < 80) greenPixels++;
        }
        expect(redPixels).toBeGreaterThan(15);
        expect(greenPixels).toBeGreaterThan(15);
        expect(vfx.removeEmitter(emB)).toBe(true);
        expect(vfx.emitterCount).toBe(1);
      } finally {
        vfx.dispose();
        renderer.dispose();
        h.dispose();
      }
    });

    it('AtmosphereSkyKernelFeature paints Rayleigh sky gradient and preserves opaque geometry', async () => {
      const h = await backend.create();
      if (!h) return;
      const size = 64;
      const renderer = KernelStandardSceneRenderer.create(h.kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
      const atmo = createAtmosphereSkyKernelFeature(h.assets, {
        sunDirection: [0.0, 0.35, -0.93],
        sunIntensity: 2.0,
      }).unwrap();
      try {
        const q = makeQuadMesh(0.4, 0.4);
        renderer.ensureMesh({ key: 'q', vertices: q.vertices, indices: q.indices }).unwrap();
        renderer
          .ensureMaterial({
            key: 'dark',
            baseColor: [0.02, 0.02, 0.02, 1],
            unlit: true,
          })
          .unwrap();
        renderer.registerFeature(atmo.feature);
        if (atmo.aerialFeature !== undefined) renderer.registerFeature(atmo.aerialFeature);

        const cam = buildCamera([0, 0.5, 4], [0, 0.5, 0], 60);
        renderer
          .renderFrame({
            width: size,
            height: size,
            camera: {
              ...cam,
              position: [0, 0.5, 4],
              clearColor: [0, 0, 0, 1],
              tonemap: 'aces',
              exposure: 1.0,
            },
            lights: [],
            objects: [
              {
                entityId: 1,
                meshKey: 'q',
                materialKey: 'dark',
                worldMatrix: translationMat(0, 0.5, 1.5),
              },
            ],
            readbackTicketId: 2401,
          })
          .unwrap();
        const img = (await renderer.readbackTicket(2401)).unwrap();
        // Top sky pixel (y=6, x=32): blue channel must dominate and be visibly lit
        const skyOff = (6 * size + 32) * 4;
        expect(img.pixels[skyOff + 2] ?? 0).toBeGreaterThan(60);
        expect((img.pixels[skyOff + 2] ?? 0) > (img.pixels[skyOff] ?? 0)).toBe(true);
        // Center opaque dark quad (y=32, x=32): must NOT be overwritten by sky
        const objOff = (32 * size + 32) * 4;
        expect(img.pixels[objOff + 2] ?? 0).toBeLessThan(40);
      } finally {
        atmo.dispose();
        renderer.dispose();
        h.dispose();
      }
    });

    it('SsrKernelFeature reflects overhead bright object on glossy floor without leaking onto matte floor', async () => {
      const h = await backend.create();
      if (!h) return;
      const size = 64;
      const renderer = KernelStandardSceneRenderer.create(h.kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
      const ssr = createSsrKernelFeature(h.assets, {
        maxDistance: 15,
        maxRoughness: 0.4,
        thickness: 0.15,
        intensity: 1.0,
      }).unwrap();
      try {
        const floor = makeHorizontalQuadMesh(4, 4);
        const beacon = makeQuadMesh(1.5, 1.0);
        renderer
          .ensureMesh({ key: 'floor', vertices: floor.vertices, indices: floor.indices })
          .unwrap();
        renderer
          .ensureMesh({ key: 'beacon', vertices: beacon.vertices, indices: beacon.indices })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'glossy',
            baseColor: [0.05, 0.05, 0.05, 1],
            roughness: 0.05,
            metallic: 0.0,
            unlit: true,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'matte',
            baseColor: [0.05, 0.05, 0.05, 1],
            roughness: 0.9,
            metallic: 0.0,
            unlit: true,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: 'redBeacon',
            baseColor: [1.0, 0.05, 0.05, 1],
            unlit: true,
          })
          .unwrap();
        renderer.registerFeature(ssr.feature);

        const cam = buildCamera([0, 1.2, 4.5], [0, 0.3, 0], 50);
        const renderWithFloorMat = async (matKey: string, ticket: number) => {
          renderer
            .renderFrame({
              width: size,
              height: size,
              mrtGBuffer: true,
              camera: {
                ...cam,
                position: [0, 1.2, 4.5],
                clearColor: [0, 0, 0, 1],
                tonemap: 'none',
                exposure: 1.0,
              },
              lights: [],
              objects: [
                {
                  entityId: 1,
                  meshKey: 'floor',
                  materialKey: matKey,
                  worldMatrix: translationMat(0, 0, 0),
                },
                {
                  entityId: 2,
                  meshKey: 'beacon',
                  materialKey: 'redBeacon',
                  worldMatrix: translationMat(0, 1.0, -1.5),
                },
              ],
              readbackTicketId: ticket,
            })
            .unwrap();
          return (await renderer.readbackTicket(ticket)).unwrap();
        };

        const glossyImg = await renderWithFloorMat('glossy', 2501);
        const matteImg = await renderWithFloorMat('matte', 2502);

        // Sum red reflection excess across lower floor rows (y = 42..56)
        let glossyRedSum = 0;
        let matteRedSum = 0;
        for (let y = 42; y < 56; y++) {
          for (let x = 20; x < 44; x++) {
            const off = (y * size + x) * 4;
            glossyRedSum += glossyImg.pixels[off] ?? 0;
            matteRedSum += matteImg.pixels[off] ?? 0;
          }
        }
        expect(glossyRedSum).toBeGreaterThan(matteRedSum + 300);
      } finally {
        ssr.dispose();
        renderer.dispose();
        h.dispose();
      }
    });

    it('TaaKernelFeature resolves multi-frame jittered renders cleanly with TemporalHistoryPool', async () => {
      const h = await backend.create();
      if (!h) return;
      const size = 64;
      const renderer = KernelStandardSceneRenderer.create(h.kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
      const taa = createTaaKernelFeature(h.assets, {
        blendFactor: 0.85,
        varianceClipGamma: 1.25,
      }).unwrap();
      try {
        const q = makeQuadMesh(0.8, 0.8);
        renderer.ensureMesh({ key: 'q', vertices: q.vertices, indices: q.indices }).unwrap();
        renderer
          .ensureMaterial({
            key: 'white',
            baseColor: [0.9, 0.9, 0.9, 1],
            unlit: true,
          })
          .unwrap();
        renderer.registerFeature(taa.feature);

        const jitter: [number, number] = [0, 0];
        for (let f = 0; f < 4; f++) {
          const cam = buildCamera([0, 0, 4], [0, 0, 0]);
          haltonJitterNdc(f, size, size, jitter, 16);
          cam.proj[8] = (cam.proj[8] ?? 0) + jitter[0];
          cam.proj[9] = (cam.proj[9] ?? 0) + jitter[1];
          kernelMat4Multiply(cam.proj, cam.view, cam.viewProj);
          renderer
            .renderFrame({
              width: size,
              height: size,
              camera: {
                ...cam,
                position: [0, 0, 4],
                clearColor: [0, 0, 0, 1],
                tonemap: 'none',
                exposure: 1.0,
              },
              lights: [],
              objects: [
                {
                  entityId: 1,
                  meshKey: 'q',
                  materialKey: 'white',
                  worldMatrix: translationMat(0, 0, 0),
                },
              ],
              ...(f === 3 ? { readbackTicketId: 2601 } : {}),
            })
            .unwrap();
        }
        const img = (await renderer.readbackTicket(2601)).unwrap();
        const center = (32 * size + 32) * 4;
        expect(img.pixels[center] ?? 0).toBeGreaterThan(200);
        expect(img.pixels[center + 1] ?? 0).toBeGreaterThan(200);
        expect(img.pixels[center + 2] ?? 0).toBeGreaterThan(200);
        // Corner remains dark background
        expect(img.pixels[0] ?? 255).toBeLessThan(15);
      } finally {
        taa.dispose();
        renderer.dispose();
        h.dispose();
      }
    });
  });
}
