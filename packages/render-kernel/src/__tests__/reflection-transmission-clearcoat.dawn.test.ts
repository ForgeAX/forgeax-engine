import { describe, expect, it } from 'vitest';
import { packPlanarReflectionUniform } from '../host-bridge/reflection-sync.js';
import {
  buildForwardZPlanarReflectionView,
  KernelStandardSceneRenderer,
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  mountRenderPluginsSync,
  packKernelMeshVertices,
  TEXTURE_FORMAT_RGBA8_UNORM,
  TEXTURE_FORMAT_RGBA16_FLOAT,
} from '../index.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

const QUAD_VERTS = packKernelMeshVertices(
  [-1.5, -1.5, 0, 1.5, -1.5, 0, 1.5, 1.5, 0, -1.5, 1.5, 0],
  [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  [0, 0, 1, 0, 1, 1, 0, 1],
);
const QUAD_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);

const FLOOR_VERTS = packKernelMeshVertices(
  [-4, 0, -4, 4, 0, -4, 4, 0, 4, -4, 0, 4],
  [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
  [0, 0, 1, 0, 1, 1, 0, 1],
);
const FLOOR_INDICES = new Uint16Array([0, 2, 1, 0, 3, 2]);

function translateMat(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function readPixel(pixels: Uint8Array, w: number, x: number, y: number): [number, number, number] {
  const off = (y * w + x) * 4;
  return [pixels[off] ?? 0, pixels[off + 1] ?? 0, pixels[off + 2] ?? 0];
}

function createSolidNormalRgba(size: number, r: number, g: number, b: number): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = r;
    out[i + 1] = g;
    out[i + 2] = b;
    out[i + 3] = 255;
  }
  return out;
}

describe('Reflection capture transmission backdrop & clearcoat horizon occlusion (Dawn GPU)', {
  timeout: 120_000,
}, () => {
  it('excludes transmissive glass when skipTransparent is true and blocks fallback white backdrop reads when hasTransmission is false', async () => {
    const deviceErrors: string[] = [];
    const kernel = await createOwnedHeadlessKernel();
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      const size = 48;
      const view = kernelMat4LookAt([0, 0, 3.2], [0, 0, 0], [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 30, new Float32Array(16));
      const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
      renderer.ensureMesh({ key: 'quad', vertices: QUAD_VERTS, indices: QUAD_INDICES }).unwrap();

      renderer
        .ensureMaterial({
          key: 'dark-crimson-wall',
          baseColor: [0.35, 0.02, 0.02, 1.0],
          unlit: true,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'clear-glass',
          baseColor: [1.0, 1.0, 1.0, 1.0],
          metallic: 0.0,
          roughness: 0.06,
          transmission: 0.96,
          ior: 1.5,
          thickness: 0.2,
          attenuationColor: [1.0, 1.0, 1.0],
          attenuationDistance: 10.0,
          transparent: true,
          noBlending: true,
          depthWrite: false,
          queue: 3002,
        })
        .unwrap();

      const objects = [
        {
          entityId: 1,
          meshKey: 'quad',
          materialKey: 'dark-crimson-wall',
          worldMatrix: translateMat(0, 0, -1.5),
        },
        {
          entityId: 2,
          meshKey: 'quad',
          materialKey: 'clear-glass',
          worldMatrix: translateMat(0, 0, 0.5),
        },
      ];

      // 1. ReflectionProbe contract: skipTransparent = true excludes the glass slab completely,
      //    so the captured face sees the true dark-crimson opaque wall behind it.
      renderer
        .renderFrame({
          width: size,
          height: size,
          camera: {
            viewProj,
            position: [0, 0, 3.2],
            near: 0.1,
            far: 30,
            clearColor: [0, 0, 0, 1],
            tonemap: 'none',
            exposure: 1.0,
            skipTransparent: true,
          },
          lights: [],
          objects,
          readbackTicketId: 9801,
        })
        .unwrap();
      const probeRb = (await renderer.readbackTicket(9801)).unwrap();
      const probePx = readPixel(probeRb.pixels, size, size >> 1, size >> 1);

      // 2. WGSL guardrail: even if a caller renders transmissive glass WITHOUT hasTransmission,
      //    bit 7 of subsurface_profile_meta.w is 0 so t_scene_backdrop (default white [1,1,1,1])
      //    is NEVER sampled — preventing the solid bright-white glass lightbulb artifact.
      renderer
        .renderFrame({
          width: size,
          height: size,
          camera: {
            viewProj,
            position: [0, 0, 3.2],
            near: 0.1,
            far: 30,
            clearColor: [0, 0, 0, 1],
            tonemap: 'none',
            exposure: 1.0,
          },
          lights: [],
          objects,
          readbackTicketId: 9802,
        })
        .unwrap();
      const unpopulatedRb = (await renderer.readbackTicket(9802)).unwrap();
      const unpopulatedPx = readPixel(unpopulatedRb.pixels, size, size >> 1, size >> 1);

      expect(deviceErrors).toEqual([]);
      // Probe capture sees dark crimson wall [0.35, 0.02, 0.02] in sRGB (~[160, 39, 39]).
      expect(probePx[0]).toBeGreaterThan(140);
      expect(probePx[0]).toBeGreaterThan(probePx[1] * 3.0);
      expect(probePx[1]).toBeLessThan(50);
      expect(probePx[2]).toBeLessThan(50);
      // Guarded unpopulated backdrop must NOT glow white (no [240, 240, 240] fallback leak).
      expect(unpopulatedPx[0]).toBeLessThan(30);
      expect(unpopulatedPx[1]).toBeLessThan(30);
      expect(unpopulatedPx[2]).toBeLessThan(30);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('refracts real emerald backdrop in both direct-target PlanarReflection and layered cubemap captures', async () => {
    const deviceErrors: string[] = [];
    const kernel = await createOwnedHeadlessKernel();
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      const w = 64;
      const h = 64;
      const eye: [number, number, number] = [0, 1.5, 3.6];
      const target: [number, number, number] = [0, 0.2, -0.8];
      const view = kernelMat4LookAt(eye, target, [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 40, new Float32Array(16));
      const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));

      renderer.ensureMesh({ key: 'quad', vertices: QUAD_VERTS, indices: QUAD_INDICES }).unwrap();
      renderer.ensureMesh({ key: 'floor', vertices: FLOOR_VERTS, indices: FLOOR_INDICES }).unwrap();
      renderer
        .ensureMaterial({
          key: 'emerald-wall',
          baseColor: [0.05, 0.85, 0.12, 1.0],
          unlit: true,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'clear-glass',
          baseColor: [1.0, 1.0, 1.0, 1.0],
          metallic: 0.0,
          roughness: 0.06,
          transmission: 0.94,
          ior: 1.5,
          thickness: 0.25,
          attenuationColor: [1.0, 1.0, 1.0],
          attenuationDistance: 10.0,
          transparent: true,
          noBlending: true,
          depthWrite: false,
          queue: 3002,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mirror-floor',
          baseColor: [0.95, 0.95, 0.95, 1.0],
          metallic: 1.0,
          roughness: 0.05,
        })
        .unwrap();

      const sceneObjects = [
        {
          entityId: 1,
          meshKey: 'quad',
          materialKey: 'emerald-wall',
          worldMatrix: translateMat(0, 1.5, -2.2),
        },
        {
          entityId: 2,
          meshKey: 'quad',
          materialKey: 'clear-glass',
          worldMatrix: translateMat(0, 1.5, -0.6),
        },
      ];

      // A. Direct-target 2D planar reflection capture with hasTransmission = true.
      const planarTexId = kernel.assets
        .createTexture({
          width: w,
          height: h,
          mipLevelCount: 1,
          format: TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: 0x10 | 0x04 | 0x01 | 0x02,
          label: 'test.planar-transmission',
        })
        .unwrap();
      const camWorld = kernelMat4Invert(view, new Float32Array(16));
      const reflView = buildForwardZPlanarReflectionView({
        world: camWorld,
        projection: proj,
        plane: [0, 1, 0, 0],
        clipBias: 0.002,
      });
      if (reflView === undefined) throw new Error('Expected planar reflection view');

      renderer
        .renderFrame({
          width: w,
          height: h,
          camera: {
            view: reflView.view,
            proj: reflView.projection,
            viewProj: reflView.viewProj,
            position: reflView.position,
            near: 0.1,
            far: 40,
            clearColor: [0, 0, 0, 0],
            tonemap: 'none',
            exposure: 1.0,
            clippingPlane: [0, 1, 0, -0.002],
            hasTransmission: true,
            hasRoughTransmission: false,
            transparentQueueCount: 3,
            transmissionPreEnd: 0,
            transmissionBackEnd: 0,
          },
          lights: [],
          objects: sceneObjects,
          outputTextureId: planarTexId,
          outputTextureFormats: ['rgba16float'],
        })
        .unwrap();

      const uboF32 = packPlanarReflectionUniform({
        textureId: planarTexId,
        viewProjection: new Float32Array(reflView.viewProj),
        plane: [0, 1, 0, 0],
        capture: [1, 0, 1, 0],
        receiverFade: [
          1 / 0.5,
          -0.2 / 0.5,
          1 / (Math.cos(0.35) - Math.cos(0.8)),
          -Math.cos(0.8) / (Math.cos(0.35) - Math.cos(0.8)),
        ],
      });
      const planarBufId = kernel.assets
        .createBuffer(
          { size: uboF32.byteLength, usage: 0x40 | 0x08 },
          new Uint8Array(uboF32.buffer),
        )
        .unwrap();
      renderer.setPlanarReflectionBinding(planarTexId, planarBufId);

      renderer
        .renderFrame({
          width: w,
          height: h,
          camera: {
            view,
            proj,
            viewProj,
            position: eye,
            near: 0.1,
            far: 40,
            clearColor: [0, 0, 0, 1],
            tonemap: 'none',
            exposure: 1.0,
          },
          lights: [],
          objects: [
            {
              entityId: 3,
              meshKey: 'floor',
              materialKey: 'mirror-floor',
              worldMatrix: translateMat(0, 0, 0),
            },
          ],
          readbackTicketId: 9803,
        })
        .unwrap();

      const floorRb = (await renderer.readbackTicket(9803)).unwrap();
      // Sample lower-middle of the mirror floor where the reflected emerald-behind-glass sits.
      const mirrorPx = readPixel(floorRb.pixels, w, w >> 1, Math.floor(h * 0.72));

      // B. Layered 6-face CubeCamera capture (outputColorLayer = 2) with hasTransmission = true.
      const cubeTexId = kernel.assets
        .createTexture({
          width: 32,
          height: 32,
          arrayLayerCount: 6,
          textureBindingViewDimension: 'cube',
          format: TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: 0x10 | 0x04 | 0x01,
          label: 'test.cube-camera-transmission',
        })
        .unwrap();
      const cubeView = kernelMat4LookAt(
        [0, 1.5, 2.0],
        [0, 1.5, -2.0],
        [0, 1, 0],
        new Float32Array(16),
      );
      const cubeProj = kernelMat4Perspective(Math.PI * 0.5, 1, 0.1, 40, new Float32Array(16));
      const cubeVp = kernelMat4Multiply(cubeProj, cubeView, new Float32Array(16));
      renderer
        .renderFrame({
          width: 32,
          height: 32,
          camera: {
            view: cubeView,
            proj: cubeProj,
            viewProj: cubeVp,
            position: [0, 1.5, 2.0],
            near: 0.1,
            far: 40,
            clearColor: [0, 0, 0, 1],
            tonemap: 'none',
            exposure: 1.0,
            hasTransmission: true,
            hasRoughTransmission: false,
            transparentQueueCount: 3,
            transmissionPreEnd: 0,
            transmissionBackEnd: 0,
          },
          lights: [],
          objects: sceneObjects,
          outputTextureId: cubeTexId,
          outputColorLayer: 2,
          outputTextureFormats: ['rgba16float'],
        })
        .unwrap();

      // Flush with a minimal readback so any queued GPU validation errors surface before asserting.
      renderer
        .renderFrame({
          width: 16,
          height: 16,
          camera: {
            view,
            proj,
            viewProj,
            position: eye,
            clearColor: [0, 0, 0, 1],
            tonemap: 'none',
            exposure: 1.0,
          },
          lights: [],
          objects: [],
          readbackTicketId: 9804,
        })
        .unwrap();
      await renderer.readbackTicket(9804);

      expect(deviceErrors).toEqual([]);
      // Reflected glass must refract bright emerald green on the silver mirror (G strongly dominant, not white!).
      expect(mirrorPx[1]).toBeGreaterThan(160);
      expect(mirrorPx[1]).toBeGreaterThan(mirrorPx[0] * 1.8);
      expect(mirrorPx[1]).toBeGreaterThan(mirrorPx[2] * 1.5);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('attenuates grazing back-horizon clearcoat specular leaks while preserving smooth clearcoat white-furnace energy', async () => {
    const deviceErrors: string[] = [];
    const kernel = await createOwnedHeadlessKernel();
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      const size = 48;
      // Steep grazing view (angle ~80 deg from +Z geometric normal) toward the +X side.
      const eye: [number, number, number] = [3.2, 0.0, 0.6];
      const view = kernelMat4LookAt(eye, [0, 0, 0], [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective((45 * Math.PI) / 180, 1, 0.1, 30, new Float32Array(16));
      const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
      renderer.ensureMesh({ key: 'quad', vertices: QUAD_VERTS, indices: QUAD_INDICES }).unwrap();

      // Flat tangent-space normal (0, 0, 1) -> (128, 128, 255).
      renderer
        .ensureTexture({
          key: 'flat-n',
          width: 4,
          height: 4,
          data: createSolidNormalRgba(4, 128, 128, 255),
          format: TEXTURE_FORMAT_RGBA8_UNORM,
        })
        .unwrap();
      // Steep tilted tangent-space normal leaning strongly away from camera (-X, 0, +Z) so
      // reflect(-v, n) bends below the geometric +Z horizon (dot(R, geom_n) < 0).
      renderer
        .ensureTexture({
          key: 'tilted-n',
          width: 4,
          height: 4,
          data: createSolidNormalRgba(4, 20, 128, 175),
          format: TEXTURE_FORMAT_RGBA8_UNORM,
        })
        .unwrap();

      const renderQuad = async (
        matKey: string,
        normalKey: string,
        baseColor: [number, number, number, number],
        ticket: number,
      ) => {
        renderer
          .ensureMaterial({
            key: matKey,
            baseColor,
            metallic: 0.0,
            roughness: 0.35,
            clearcoat: 1.0,
            clearcoatRoughness: 0.08,
            normalTextureKey: normalKey,
          })
          .unwrap();
        renderer
          .renderFrame({
            width: size,
            height: size,
            camera: {
              view,
              proj,
              viewProj,
              position: eye,
              near: 0.1,
              far: 30,
              clearColor: [0, 0, 0, 1],
              tonemap: 'none',
              exposure: 1.0,
            },
            lights: [],
            skylight: {
              skyColor: [1.0, 1.0, 1.0],
              groundColor: [1.0, 1.0, 1.0],
              intensity: 1.0,
            },
            objects: [
              {
                entityId: 1,
                meshKey: 'quad',
                materialKey: matKey,
                worldMatrix: translateMat(0, 0, 0),
              },
            ],
            readbackTicketId: ticket,
          })
          .unwrap();
        const rb = (await renderer.readbackTicket(ticket)).unwrap();
        return readPixel(rb.pixels, size, size >> 1, size >> 1);
      };

      // Dark base color isolates the clearcoat + base specular IBL lobe directly.
      const flatGrazingPx = await renderQuad('cc-flat', 'flat-n', [0.02, 0.02, 0.02, 1.0], 9805);
      const tiltedHorizonPx = await renderQuad(
        'cc-tilted',
        'tilted-n',
        [0.02, 0.02, 0.02, 1.0],
        9806,
      );
      // White furnace on smooth flat normal: energy stays cleanly conserved near 1.0 without blowing up.
      const frontView = kernelMat4LookAt([0, 0, 3.0], [0, 0, 0], [0, 1, 0], new Float32Array(16));
      const frontVp = kernelMat4Multiply(proj, frontView, new Float32Array(16));
      renderer
        .ensureMaterial({
          key: 'cc-furnace',
          baseColor: [1.0, 1.0, 1.0, 1.0],
          metallic: 0.0,
          roughness: 0.5,
          clearcoat: 1.0,
          clearcoatRoughness: 0.08,
        })
        .unwrap();
      renderer
        .renderFrame({
          width: size,
          height: size,
          camera: {
            view: frontView,
            proj,
            viewProj: frontVp,
            position: [0, 0, 3.0],
            near: 0.1,
            far: 30,
            clearColor: [0, 0, 0, 1],
            tonemap: 'none',
            exposure: 1.0,
          },
          lights: [],
          skylight: {
            skyColor: [0.8, 0.8, 0.8],
            groundColor: [0.8, 0.8, 0.8],
            intensity: 1.0,
          },
          objects: [
            {
              entityId: 1,
              meshKey: 'quad',
              materialKey: 'cc-furnace',
              worldMatrix: translateMat(0, 0, 0),
            },
          ],
          readbackTicketId: 9807,
        })
        .unwrap();
      const furnaceRb = (await renderer.readbackTicket(9807)).unwrap();
      const furnacePx = readPixel(furnaceRb.pixels, size, size >> 1, size >> 1);

      expect(deviceErrors).toEqual([]);
      // Back-horizon tilted normal must be significantly attenuated compared to flat grazing Fresnel.
      expect(flatGrazingPx[0]).toBeGreaterThan(70);
      expect(tiltedHorizonPx[0]).toBeLessThan(flatGrazingPx[0] * 0.75);
      // White furnace under 0.8 linear uniform sky stays conserved around sRGB(0.8) = 231/255
      // (neither blowing up > 240 nor darkened < 215 by horizon occlusion when n == geom_n).
      expect(furnacePx[0]).toBeGreaterThan(215);
      expect(furnacePx[0]).toBeLessThan(240);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });
});
