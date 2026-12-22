import { describe, expect, it } from 'vitest';
import { Materials } from '../host-bridge/contracts/materials.js';
import { KernelCustomSurfaceSync } from '../host-bridge/custom-surface-sync.js';
import { packPlanarReflectionUniform } from '../host-bridge/reflection-sync.js';
import {
  buildForwardZPlanarReflectionView,
  KernelStandardSceneRenderer,
  kernelMat4Invert,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
  TEXTURE_FORMAT_RGBA16_FLOAT,
} from '../index.js';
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

// Half-flat (top normal = +Y) and half-vertical (side normal = +Z) mesh for slope blending proof.
const SLOPE_VERTS = packKernelMeshVertices(
  [
    // Left quad (x in [-1.4, 0]): upward-facing normal (0, 1, 0)
    -1.4, -1.2, 0, 0.0, -1.2, 0, 0.0, 1.2, 0, -1.4, 1.2, 0,
    // Right quad (x in [0, 1.4]): vertical cliff normal (0, 0, 1)
    0.0, -1.2, 0, 1.4, -1.2, 0, 1.4, 1.2, 0, 0.0, 1.2, 0,
  ],
  [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  [0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1],
);
const SLOPE_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);

function translateMat(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function readPixel(pixels: Uint8Array, w: number, x: number, y: number): [number, number, number] {
  const off = (y * w + x) * 4;
  return [pixels[off] ?? 0, pixels[off + 1] ?? 0, pixels[off + 2] ?? 0];
}

function createCheckerRgba(size: number, cell: number): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dark = (((x / cell) | 0) + ((y / cell) | 0)) % 2 === 0;
      const off = (y * size + x) * 4;
      out[off] = dark ? 15 : 245;
      out[off + 1] = dark ? 20 : 235;
      out[off + 2] = dark ? 35 : 250;
      out[off + 3] = 255;
    }
  }
  return out;
}

function createFlatNormalRgba(size: number): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = 128;
    out[i + 1] = 128;
    out[i + 2] = 255;
    out[i + 3] = 255;
  }
  return out;
}

describe('Stream 3 Dawn GPU end-to-end verification (glass, transmission, rough planar reflection, triplanar & surfaceWgsl)', {
  timeout: 120_000,
}, () => {
  it('renders 2-pass thin-translucent glass with linear (non-squared) coverage radiance and 0 GPU errors', async () => {
    const deviceErrors: string[] = [];
    const kernel = await createOwnedHeadlessKernel();
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();

    try {
      const size = 48;
      const view = kernelMat4LookAt([0, 0, 3.0], [0, 0, 0], [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 30, new Float32Array(16));
      const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
      renderer.ensureMesh({ key: 'quad', vertices: QUAD_VERTS, indices: QUAD_INDICES }).unwrap();

      const renderWithCoverage = async (coverage: number, ticket: number) => {
        renderer
          .ensureMaterial({
            key: `glass-filter-${coverage}`,
            shadingModel: 'thin-translucent',
            thinTranslucentStage: 'filter',
            thinTransmittanceColor: [0.85, 0.9, 0.95],
            thinSurfaceCoverage: coverage,
            thinCoatingOpacity: 0.0,
            baseColor: [0.1, 0.15, 0.2, 1.0],
            roughness: 0.45,
            ior: 1.52,
            transparent: true,
            multiplicativeBlend: true,
            blendMode: 'multiply',
            depthWrite: false,
            doubleSided: true,
            queue: 3000,
          })
          .unwrap();
        renderer
          .ensureMaterial({
            key: `glass-rad-${coverage}`,
            shadingModel: 'thin-translucent',
            thinTranslucentStage: 'radiance',
            thinTransmittanceColor: [0.85, 0.9, 0.95],
            thinSurfaceCoverage: coverage,
            thinCoatingOpacity: 0.0,
            baseColor: [0.1, 0.15, 0.2, 1.0],
            roughness: 0.45,
            ior: 1.52,
            transparent: true,
            additive: true,
            blendMode: 'additive',
            depthWrite: false,
            doubleSided: true,
            queue: 3000,
          })
          .unwrap();

        renderer
          .renderFrame({
            width: size,
            height: size,
            camera: {
              viewProj,
              position: [0, 0, 3.0],
              near: 0.1,
              far: 30,
              clearColor: [0.0, 0.0, 0.0, 1.0],
              tonemap: 'none',
              exposure: 1.0,
            },
            lights: [
              {
                kind: 'directional',
                direction: [0.35, -0.35, -0.86],
                color: [1.0, 0.95, 0.9],
                intensity: 1.2,
              },
            ],
            skylight: {
              skyColor: [0.5, 0.65, 0.85],
              groundColor: [0.25, 0.3, 0.35],
              intensity: 1.5,
            },
            objects: [
              {
                entityId: 1,
                meshKey: 'quad',
                materialKey: `glass-filter-${coverage}`,
                worldMatrix: translateMat(0, 0, 0),
              },
              {
                entityId: 2,
                meshKey: 'quad',
                materialKey: `glass-rad-${coverage}`,
                worldMatrix: translateMat(0, 0, 0),
              },
            ],
            readbackTicketId: ticket,
          })
          .unwrap();
        const rb = (await renderer.readbackTicket(ticket)).unwrap();
        return readPixel(rb.pixels, size, size >> 1, size >> 1);
      };

      const pxLow = await renderWithCoverage(0.25, 9101);
      const pxFull = await renderWithCoverage(1.0, 9102);
      const toLinearLum = (px: [number, number, number]) =>
        ((px[0] / 255) ** 2.2 + (px[1] / 255) ** 2.2 + (px[2] / 255) ** 2.2) / 3;
      const linLow = toLinearLum(pxLow);
      const linFull = toLinearLum(pxFull);

      expect(deviceErrors).toEqual([]);
      // Ensure full-coverage reading is bright but unclipped in rgba8unorm.
      expect(pxFull[0]).toBeGreaterThan(40);
      expect(pxFull[0]).toBeLessThan(250);
      // Linear coverage scaling: linLow / linFull should be ~0.25 (definitely >> 0.0625 squared bug!).
      const ratio = linLow / Math.max(linFull, 1e-6);
      expect(ratio).toBeGreaterThan(0.18);
      expect(ratio).toBeLessThan(0.35);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('refracts the real opaque backdrop through queue-3002 transmissive glacier ice', async () => {
    const deviceErrors: string[] = [];
    const kernel = await createOwnedHeadlessKernel();
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();

    try {
      const size = 48;
      const view = kernelMat4LookAt([0, 0, 3.2], [0, 0, 0], [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 30, new Float32Array(16));
      const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
      renderer.ensureMesh({ key: 'quad', vertices: QUAD_VERTS, indices: QUAD_INDICES }).unwrap();

      renderer
        .ensureMaterial({
          key: 'bright-bg',
          baseColor: [0.9, 0.25, 0.1, 1.0],
          unlit: true,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'ice-slab',
          baseColor: [0.8, 0.95, 1.0, 1.0],
          metallic: 0.0,
          roughness: 0.12,
          transmission: 0.9,
          ior: 1.31,
          thickness: 0.4,
          attenuationColor: [0.85, 0.95, 1.0],
          attenuationDistance: 4.0,
          transparent: true,
          noBlending: true,
          depthWrite: false,
          queue: 3002,
        })
        .unwrap();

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
            hasTransmission: true,
            hasRoughTransmission: true,
            transparentQueueCount: 3,
            transmissionPreEnd: 0,
            transmissionBackEnd: 0,
          },
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'quad',
              materialKey: 'bright-bg',
              worldMatrix: translateMat(0, 0, -1.5),
            },
            {
              entityId: 2,
              meshKey: 'quad',
              materialKey: 'ice-slab',
              worldMatrix: translateMat(0, 0, 0.5),
            },
          ],
          readbackTicketId: 9201,
        })
        .unwrap();

      const rb = (await renderer.readbackTicket(9201)).unwrap();
      const center = readPixel(rb.pixels, size, size >> 1, size >> 1);
      expect(deviceErrors).toEqual([]);
      // Red backdrop refracted through transmissive ice must be strongly visible (R >> B).
      expect(center[0]).toBeGreaterThan(80);
      expect(center[0]).toBeGreaterThan(center[2] * 1.8);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('produces visibly blurred roughness-driven planar reflections via 13-tap prefiltered mip chain', async () => {
    const deviceErrors: string[] = [];
    const kernel = await createOwnedHeadlessKernel();
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();

    try {
      const w = 96;
      const h = 64;
      const eye: [number, number, number] = [0, 1.6, 3.8];
      const target: [number, number, number] = [0, 0.15, -0.8];
      const view = kernelMat4LookAt(eye, target, [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective(
        (52 * Math.PI) / 180,
        w / h,
        0.1,
        40,
        new Float32Array(16),
      );
      const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));

      renderer.ensureMesh({ key: 'wall', vertices: QUAD_VERTS, indices: QUAD_INDICES }).unwrap();
      renderer.ensureMesh({ key: 'floor', vertices: FLOOR_VERTS, indices: FLOOR_INDICES }).unwrap();
      renderer
        .ensureTexture({
          key: 'checker',
          width: 64,
          height: 64,
          data: createCheckerRgba(64, 8),
          srgb: true,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'checker-wall',
          baseColor: [1, 1, 1, 1],
          baseColorTextureKey: 'checker',
          emissive: [1.5, 1.5, 1.5],
          emissiveTextureKey: 'checker',
          unlit: true,
        })
        .unwrap();

      const mipCount = 6;
      const planarTexId = kernel.assets
        .createTexture({
          width: w,
          height: h,
          mipLevelCount: mipCount,
          format: TEXTURE_FORMAT_RGBA16_FLOAT,
          usage: 0x10 | 0x04 | 0x01 | 0x02,
          label: 'test.planar-capture',
        })
        .unwrap();

      const camWorld = kernelMat4Invert(view, new Float32Array(16));
      const reflView = buildForwardZPlanarReflectionView({
        world: camWorld,
        projection: proj,
        plane: [0, 1, 0, 0],
        clipBias: 0.004,
      });
      if (reflView === undefined) {
        throw new Error('Expected planar reflection view');
      }

      // Render mirrored capture + run 13-tap prefiltered mip downsample chain.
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
            clearColor: [0.02, 0.03, 0.05, 1],
            tonemap: 'none',
            exposure: 1.0,
          },
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'wall',
              materialKey: 'checker-wall',
              worldMatrix: translateMat(0, 1.5, -2.0),
            },
          ],
          outputTextureId: planarTexId,
          outputTextureFormats: ['rgba16float'],
          postPrefilterMipGens: [
            { textureId: planarTexId, mipLevelCount: mipCount, format: 'rgba16float' },
          ],
        })
        .unwrap();

      const uboF32 = packPlanarReflectionUniform({
        textureId: planarTexId,
        viewProjection: new Float32Array(reflView.viewProj),
        plane: [0, 1, 0, 0],
        capture: [1, 0, mipCount, 0],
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

      const measureFloorVariance = async (roughness: number, ticket: number) => {
        const key = `floor-r-${roughness}`;
        renderer
          .ensureMaterial({
            key,
            baseColor: [0.02, 0.02, 0.03, 1.0],
            metallic: 0.95,
            roughness,
          })
          .unwrap();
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
                entityId: 1,
                meshKey: 'wall',
                materialKey: 'checker-wall',
                worldMatrix: translateMat(0, 1.5, -2.0),
              },
              {
                entityId: 2,
                meshKey: 'floor',
                materialKey: key,
                worldMatrix: translateMat(0, 0, 0),
              },
            ],
            readbackTicketId: ticket,
          })
          .unwrap();
        const rb = (await renderer.readbackTicket(ticket)).unwrap();
        const samples: number[] = [];
        // Sample lower half (the reflective floor showing the checkerboard reflection).
        for (let y = Math.floor(h * 0.58); y < Math.floor(h * 0.88); y++) {
          for (let x = Math.floor(w * 0.3); x < Math.floor(w * 0.7); x++) {
            const [r, g, b] = readPixel(rb.pixels, w, x, y);
            samples.push((r + g + b) / 3);
          }
        }
        const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
        const variance = samples.reduce((a, v) => a + (v - mean) * (v - mean), 0) / samples.length;
        return { mean, stdDev: Math.sqrt(variance) };
      };

      const mirror = await measureFloorVariance(0.02, 9301);
      const frosted = await measureFloorVariance(0.32, 9302);

      expect(deviceErrors).toEqual([]);
      expect(mirror.mean).toBeGreaterThan(25);
      expect(frosted.mean).toBeGreaterThan(20);
      // Rough frosted reflection must be significantly smoother (lower contrast variance) than crisp mirror.
      expect(frosted.stdDev).toBeLessThan(mirror.stdDev * 0.75);

      renderer.setPlanarReflectionBinding(0, 0);
      kernel.assets.destroyBuffer(planarBufId);
      kernel.assets.destroyTexture(planarTexId);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('compiles and renders triplanar + clearcoatNormalTexture and inline surfaceWgsl slope blending with 0 GPU errors', async () => {
    const deviceErrors: string[] = [];
    const kernel = await createOwnedHeadlessKernel();
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();

    try {
      const size = 48;
      const view = kernelMat4LookAt([0, 0, 3.2], [0, 0, 0], [0, 1, 0], new Float32Array(16));
      const proj = kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 30, new Float32Array(16));
      const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));

      renderer.ensureMesh({ key: 'quad', vertices: QUAD_VERTS, indices: QUAD_INDICES }).unwrap();
      renderer.ensureMesh({ key: 'slope', vertices: SLOPE_VERTS, indices: SLOPE_INDICES }).unwrap();
      renderer
        .ensureTexture({
          key: 'flat-n',
          width: 4,
          height: 4,
          data: createFlatNormalRgba(4),
          srgb: false,
        })
        .unwrap();

      // 1. Triplanar + clearcoatNormalTexture (R7D snow material crash regression proof).
      renderer
        .ensureMaterial({
          key: 'snow-triplanar-cc',
          baseColor: [0.82, 0.88, 0.96, 1.0],
          roughness: 0.75,
          clearcoat: 0.25,
          clearcoatRoughness: 0.2,
          clearcoatNormalTextureKey: 'flat-n',
          triplanar: { space: 'world', scale: 0.25, sharpness: 3.5 },
        })
        .unwrap();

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
            exposure: 1,
          },
          lights: [
            { kind: 'directional', direction: [0, -0.6, -0.8], color: [1, 1, 1], intensity: 2.5 },
          ],
          objects: [
            {
              entityId: 1,
              meshKey: 'quad',
              materialKey: 'snow-triplanar-cc',
              worldMatrix: translateMat(0, 0, 0),
            },
          ],
          readbackTicketId: 9401,
        })
        .unwrap();
      const rbSnow = (await renderer.readbackTicket(9401)).unwrap();
      const snowCenter = readPixel(rbSnow.pixels, size, size >> 1, size >> 1);
      expect(snowCenter[2]).toBeGreaterThan(80);

      // 2. Runtime inline surfaceWgsl world-normal snow-to-basalt slope blending.
      const slopeMatAsset = Materials.standard({
        surfaceWgsl: /* wgsl */ `
fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
  var s = default_surface_data(input);
  let snow = smoothstep(0.45, 0.75, input.vertexNormalWS.y);
  s.baseColor = mix(vec3<f32>(0.05, 0.06, 0.08), vec3<f32>(0.88, 0.92, 0.98), snow);
  s.roughness = mix(0.85, 0.55, snow);
  s.emissive = mix(vec3<f32>(0.002, 0.003, 0.004), vec3<f32>(0.75, 0.82, 0.92), snow);
  return s;
}
`,
      });
      const customSync = new KernelCustomSurfaceSync();
      const resolved = customSync.resolveSurface(
        renderer as never,
        slopeMatAsset,
        undefined,
        undefined,
        undefined,
        0,
      );
      if (resolved?.customShaderKey === undefined) {
        throw new Error('Expected resolved inline surfaceWgsl shader key');
      }

      renderer
        .ensureMaterial({
          key: 'slope-inline-wgsl',
          baseColor: [1, 1, 1, 1],
          customShaderKey: resolved.customShaderKey,
          extraParams: resolved.extraParams,
        })
        .unwrap();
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
            exposure: 1,
          },
          lights: [],
          objects: [
            {
              entityId: 2,
              meshKey: 'slope',
              materialKey: 'slope-inline-wgsl',
              worldMatrix: translateMat(0, 0, 0),
            },
          ],
          readbackTicketId: 9402,
        })
        .unwrap();
      const rbSlope = (await renderer.readbackTicket(9402)).unwrap();
      const leftSnow = readPixel(rbSlope.pixels, size, Math.floor(size * 0.25), size >> 1);
      const rightBasalt = readPixel(rbSlope.pixels, size, Math.floor(size * 0.75), size >> 1);

      expect(deviceErrors).toEqual([]);
      expect((leftSnow[0] + leftSnow[1] + leftSnow[2]) / 3).toBeGreaterThan(140);
      expect((rightBasalt[0] + rightBasalt[1] + rightBasalt[2]) / 3).toBeLessThan(40);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });
});
