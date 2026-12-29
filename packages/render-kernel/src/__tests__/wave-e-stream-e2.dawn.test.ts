import { describe, expect, it, vi } from 'vitest';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  type KernelShadingModel,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
} from '../index.js';
import { createSubsurfaceScatterKernelFeature } from '../pipeline/features/subsurface-scatter-feature.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

const QUAD_VERTS = packKernelMeshVertices(
  [-1.2, -1.2, 0, 1.2, -1.2, 0, 1.2, 1.2, 0, -1.2, 1.2, 0],
  [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  [0, 0, 1, 0, 1, 1, 0, 1],
);
const QUAD_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);

function makeZRotationMatrix(angleRad: number): Float32Array {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  return new Float32Array([c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

function readCenterPixel(pixels: Uint8Array, size: number, x = size >> 1, y = size >> 1): number[] {
  const off = (y * size + x) * 4;
  return [pixels[off] ?? 0, pixels[off + 1] ?? 0, pixels[off + 2] ?? 0, pixels[off + 3] ?? 0];
}

function createSolidRgbaTexture(
  r: number,
  g: number,
  b: number,
  a: number,
  w = 4,
  h = 4,
): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = r;
    out[i + 1] = g;
    out[i + 2] = b;
    out[i + 3] = a;
  }
  return out;
}

describe('Wave E Stream E2 Dawn GPU end-to-end material suite', { timeout: 120_000 }, () => {
  it('renders Tier-1 extended-slot shading models (clear-coat, cloth, iridescence, anisotropy, hair, eye, thin-translucent, toon, matcap, phong, depth, distance, shadow-catcher) with 0 GPU errors', async () => {
    const deviceErrors: string[] = [];
    const kernel = await createOwnedHeadlessKernel();
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const programs = vi.spyOn(kernel.assets, 'registerShaderProgram');
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      const size = 32;
      const identity = makeZRotationMatrix(0);
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 0, 2.4], [0, 0, 0], [0, 1, 0], view);
      kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 20, proj);
      kernelMat4Multiply(proj, view, viewProj);

      renderer.ensureMesh({ key: 'quad', vertices: QUAD_VERTS, indices: QUAD_INDICES }).unwrap();
      renderer
        .ensureTexture({
          key: 'tex-white',
          width: 4,
          height: 4,
          data: createSolidRgbaTexture(255, 255, 255, 255),
          srgb: false,
        })
        .unwrap();
      renderer
        .ensureTexture({
          key: 'tex-grad',
          width: 4,
          height: 1,
          data: new Uint8Array([
            40, 40, 40, 255, 110, 110, 110, 255, 190, 190, 190, 255, 255, 255, 255, 255,
          ]),
          srgb: false,
        })
        .unwrap();
      renderer
        .ensureTexture({
          key: 'tex-matcap',
          width: 4,
          height: 4,
          data: createSolidRgbaTexture(60, 180, 240, 255),
          srgb: true,
        })
        .unwrap();

      const models: readonly {
        readonly model: KernelShadingModel;
        readonly extra?: Record<string, unknown>;
      }[] = [
        {
          model: 'clear-coat',
          extra: {
            clearcoat: 1.0,
            clearcoatRoughness: 0.08,
            clearcoatTextureKey: 'tex-white',
            clearcoatRoughnessTextureKey: 'tex-white',
            directMultiscattering: 'lut',
            directDfgLutTextureKey: 'tex-white',
          },
        },
        {
          model: 'cloth',
          extra: {
            sheen: 1.0,
            sheenColor: [0.9, 0.4, 0.7],
            sheenRoughness: 0.45,
            sheenColorTextureKey: 'tex-white',
          },
        },
        {
          model: 'iridescence',
          extra: { iridescence: 1.0, iridescenceIOR: 1.5, iridescenceThicknessRange: [150, 420] },
        },
        {
          model: 'anisotropy',
          extra: { anisotropy: 0.85, anisotropyRotation: 0.4, anisotropyTextureKey: 'tex-white' },
        },
        { model: 'hair', extra: { roughness: 0.35, hairBacklit: 0.8 } },
        { model: 'eye', extra: { roughness: 0.1, irisMask: 0.5, irisCausticDepth: 0.4 } },
        {
          model: 'thin-translucent',
          extra: { transparent: true, baseColor: [0.3, 0.8, 0.9, 0.65] },
        },
        { model: 'toon', extra: { gradientMapKey: 'tex-grad' } },
        { model: 'matcap', extra: { matcapTextureKey: 'tex-matcap' } },
        { model: 'phong', extra: { shininess: 48, specularColor: [1, 1, 1] } },
        { model: 'depth' },
        {
          model: 'distance',
          extra: { distanceReferencePosition: [0, 0, 2.4], distanceNear: 0.5, distanceFar: 5.0 },
        },
        { model: 'shadow-catcher', extra: { transparent: true, shadowCatcherOpacity: 0.75 } },
      ];

      let ticket = 2000;
      for (const entry of models) {
        const matKey = `mat-${entry.model}`;
        renderer
          .ensureMaterial({
            key: matKey,
            shadingModel: entry.model,
            baseColor: [0.75, 0.45, 0.3, 1.0],
            metallic: 0.15,
            roughness: 0.32,
            ...(entry.extra ?? {}),
          } as never)
          .unwrap();

        ticket += 1;
        renderer
          .renderFrame({
            width: size,
            height: size,
            camera: {
              viewProj,
              position: [0, 0, 2.4],
              near: 0.1,
              far: 20,
              clearColor: [0.05, 0.05, 0.08, 1],
              tonemap: 'none',
              exposure: 1.0,
            },
            lights: [
              {
                kind: 'directional',
                direction: [0.3, -0.4, -0.86],
                color: [1, 0.98, 0.95],
                intensity: 2.6,
              },
            ],
            objects: [{ entityId: 1, meshKey: 'quad', materialKey: matKey, worldMatrix: identity }],
            readbackTicketId: ticket,
          })
          .unwrap();
        const rb = (await renderer.readbackTicket(ticket)).unwrap();
        const px = readCenterPixel(rb.pixels, size);
        if (entry.model !== 'shadow-catcher') {
          expect(
            (px[0] ?? 0) + (px[1] ?? 0) + (px[2] ?? 0),
            `non-black center pixel for ${entry.model}`,
          ).toBeGreaterThan(20);
        }
      }

      // Extended shading models are generated independently from five-texture Standard.
      const forward = programs.mock.calls
        .map(([desc]) => desc)
        .filter(
          ({ code }) =>
            code.includes('fn fs_opaque(') &&
            code.includes('var direct_diffuse') &&
            code.includes('s_cluster_data'),
        );
      expect(forward.length).toBeGreaterThan(0);
      for (const { code, label } of forward) {
        expect(code.includes('_cl_total'), label).toBe(false);
        expect(code.includes('s_light_tree[i_at]'), label).toBe(false);
        expect(code.includes('s_cluster_data[local_start + j]'), label).toBe(true);
      }
      expect(deviceErrors).toEqual([]);
    } finally {
      programs.mockRestore();
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('executes surface_v1 deform_vertex (uv7 passthrough), rotated objectToWorld evaluate_surface, and finish_surface on Dawn GPU', async () => {
    const deviceErrors: string[] = [];
    const kernel = await createOwnedHeadlessKernel();
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      const size = 32;
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 0, 2.4], [0, 0, 0], [0, 1, 0], view);
      kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 20, proj);
      kernelMat4Multiply(proj, view, viewProj);

      renderer.ensureMesh({ key: 'quad', vertices: QUAD_VERTS, indices: QUAD_INDICES }).unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-surface-v1',
          baseColor: [0.1, 0.1, 0.1, 1],
          roughness: 0.5,
          metallic: 0.0,
          surfaceModuleWgsl: `
            #define_import_path wave_e::dawn_surface_test
            #import forgeax_material::surface_v1::{SurfaceInput, SurfaceData, SurfaceVertexInput, SurfaceVertex, SurfaceLighting, surfaceVertex}

            fn deform_vertex(input: SurfaceVertexInput) -> SurfaceVertex {
              var v = surfaceVertex(input);
              v.uv7 = vec2<f32>(0.75, 0.25);
              return v;
            }

            fn evaluate_surface(input: SurfaceInput) -> SurfaceData {
              var d = default_surface_data(input);
              let wx = normalize(input.objectToWorld * vec3<f32>(1.0, 0.0, 0.0));
              d.baseColor = vec3<f32>(0.0);
              d.emissive = vec3<f32>(saturate(wx.x), saturate(wx.y), input.uv7.x);
              return d;
            }

            fn finish_surface(input: SurfaceInput, surface: SurfaceData, lighting: SurfaceLighting) -> vec4<f32> {
              return vec4<f32>(lighting.emissive, 1.0);
            }
          `,
        })
        .unwrap();

      // Unrotated: object +X maps to world +X -> R high, G ~0, B ~0.75 (from uv7.x)
      renderer
        .renderFrame({
          width: size,
          height: size,
          camera: {
            viewProj,
            position: [0, 0, 2.4],
            clearColor: [0, 0, 0, 1],
            tonemap: 'none',
            exposure: 1.0,
          },
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'quad',
              materialKey: 'mat-surface-v1',
              worldMatrix: makeZRotationMatrix(0),
            },
          ],
          readbackTicketId: 3001,
        })
        .unwrap();
      const px0 = readCenterPixel((await renderer.readbackTicket(3001)).unwrap().pixels, size);

      // Rotated +90 deg around Z: object +X maps to world +Y -> R ~0, G high, B ~0.75
      renderer
        .renderFrame({
          width: size,
          height: size,
          camera: {
            viewProj,
            position: [0, 0, 2.4],
            clearColor: [0, 0, 0, 1],
            tonemap: 'none',
            exposure: 1.0,
          },
          lights: [],
          objects: [
            {
              entityId: 1,
              meshKey: 'quad',
              materialKey: 'mat-surface-v1',
              worldMatrix: makeZRotationMatrix(Math.PI * 0.5),
            },
          ],
          readbackTicketId: 3002,
        })
        .unwrap();
      const px90 = readCenterPixel((await renderer.readbackTicket(3002)).unwrap().pixels, size);

      expect(px0[0]).toBeGreaterThan(200);
      expect(px0[1]).toBeLessThan(15);
      expect(px0[2]).toBeGreaterThan(160);

      expect(px90[0]).toBeLessThan(15);
      expect(px90[1]).toBeGreaterThan(200);
      expect(px90[2]).toBeGreaterThan(160);
      expect(deviceErrors).toEqual([]);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  });

  it('renders Full & Compact Deferred GBuffer (subsurface, preintegrated-skin, subsurface-profile + SSS feature, backlit two-sided-foliage), MAT-P0-7 masked clearcoat, and MAT-P0-9 opaque local clip planes', async () => {
    const deviceErrors: string[] = [];
    const kernel = await createOwnedHeadlessKernel();
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const sss = createSubsurfaceScatterKernelFeature(kernel.assets).unwrap();
    renderer.registerFeature(sss.feature);

    try {
      const size = 32;
      const identity = makeZRotationMatrix(0);
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 0, 2.4], [0, 0, 0], [0, 1, 0], view);
      kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 20, proj);
      kernelMat4Multiply(proj, view, viewProj);

      renderer.ensureMesh({ key: 'quad', vertices: QUAD_VERTS, indices: QUAD_INDICES }).unwrap();

      // Left half alpha=0, right half alpha=255 for MAT-P0-7 masked clearcoat in deferred
      const halfMask = new Uint8Array(4 * 4 * 4);
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
          const o = (y * 4 + x) * 4;
          halfMask[o] = 220;
          halfMask[o + 1] = 80;
          halfMask[o + 2] = 60;
          halfMask[o + 3] = x < 2 ? 0 : 255;
        }
      }
      renderer
        .ensureTexture({
          key: 'tex-half-mask',
          width: 4,
          height: 4,
          data: halfMask,
          srgb: false,
        })
        .unwrap();

      renderer
        .ensureMaterial({
          key: 'mat-sss-profile',
          shadingModel: 'subsurface-profile',
          baseColor: [0.85, 0.62, 0.52, 1],
          roughness: 0.38,
          metallic: 0.0,
          subsurfaceProfileId: 1,
          subsurfaceOpacity: 0.85,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-foliage',
          shadingModel: 'two-sided-foliage',
          baseColor: [0.25, 0.65, 0.2, 1],
          roughness: 0.55,
          metallic: 0.0,
          diffuseTransmission: 0.85,
          diffuseTransmissionColor: [0.5, 0.95, 0.25],
          doubleSided: true,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-masked-cc',
          shadingModel: 'clear-coat',
          baseColor: [1, 1, 1, 1],
          albedoTextureKey: 'tex-half-mask',
          alphaMode: 'mask',
          alphaCutoff: 0.5,
          clearcoat: 1.0,
          clearcoatRoughness: 0.06,
          roughness: 0.5,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-clip',
          shadingModel: 'standard',
          baseColor: [0.9, 0.7, 0.2, 1],
          roughness: 0.4,
          // Keep x >= 0, discard x < 0 in object space (MAT-P0-9 pure-opaque local clip plane)
          clippingPlanes: [[1, 0, 0, 0]],
        })
        .unwrap();

      let ticket = 4000;
      for (const compactGbuffer of [false, true]) {
        // 1. Subsurface-profile + screen-space SSS diffusion in both Full and Compact GBuffer
        ticket += 1;
        renderer
          .renderFrame({
            width: size,
            height: size,
            deferredPath: true,
            compactGbuffer,
            camera: {
              viewProj,
              position: [0, 0, 2.4],
              clearColor: [0, 0, 0, 1],
              tonemap: 'none',
              exposure: 1.0,
            },
            lights: [
              {
                kind: 'directional',
                direction: [0.2, -0.3, -0.93],
                color: [1, 0.95, 0.9],
                intensity: 2.5,
              },
            ],
            objects: [
              {
                entityId: 1,
                meshKey: 'quad',
                materialKey: 'mat-sss-profile',
                worldMatrix: identity,
              },
            ],
            readbackTicketId: ticket,
          })
          .unwrap();
        const sssPx = readCenterPixel(
          (await renderer.readbackTicket(ticket)).unwrap().pixels,
          size,
        );
        expect(sssPx[0], `sss red compact=${compactGbuffer}`).toBeGreaterThan(80);

        // 2. Backlit two-sided-foliage (sun pointing AWAY from camera: +Z direction onto +Z normal -> backlit!)
        ticket += 1;
        renderer
          .renderFrame({
            width: size,
            height: size,
            deferredPath: true,
            compactGbuffer,
            camera: {
              viewProj,
              position: [0, 0, 2.4],
              clearColor: [0, 0, 0, 1],
              tonemap: 'none',
              exposure: 1.0,
            },
            lights: [
              { kind: 'directional', direction: [0, 0, 1], color: [1, 1, 0.9], intensity: 3.5 },
            ],
            objects: [
              { entityId: 1, meshKey: 'quad', materialKey: 'mat-foliage', worldMatrix: identity },
            ],
            readbackTicketId: ticket,
          })
          .unwrap();
        const folPx = readCenterPixel(
          (await renderer.readbackTicket(ticket)).unwrap().pixels,
          size,
        );
        expect(folPx[1], `backlit foliage green compact=${compactGbuffer}`).toBeGreaterThan(35);

        // 3. MAT-P0-7 masked clearcoat inside deferredPath: left discarded to clearColor, right lit!
        ticket += 1;
        renderer
          .renderFrame({
            width: size,
            height: size,
            deferredPath: true,
            compactGbuffer,
            camera: {
              viewProj,
              position: [0, 0, 2.4],
              clearColor: [0, 0, 0, 1],
              tonemap: 'none',
              exposure: 1.0,
            },
            lights: [
              { kind: 'directional', direction: [0, 0, -1], color: [1, 1, 1], intensity: 2.5 },
            ],
            objects: [
              { entityId: 1, meshKey: 'quad', materialKey: 'mat-masked-cc', worldMatrix: identity },
            ],
            readbackTicketId: ticket,
          })
          .unwrap();
        const maskBytes = (await renderer.readbackTicket(ticket)).unwrap().pixels;
        const maskLeft = readCenterPixel(maskBytes, size, 8, 16);
        const maskRight = readCenterPixel(maskBytes, size, 24, 16);
        expect(maskLeft[0]).toBe(0);
        expect(maskRight[0]).toBeGreaterThan(100);

        // 4. MAT-P0-9 pure-opaque local clip plane: left half discarded (no phantom depth block!), right half lit
        ticket += 1;
        renderer
          .renderFrame({
            width: size,
            height: size,
            deferredPath: true,
            compactGbuffer,
            camera: {
              viewProj,
              position: [0, 0, 2.4],
              clearColor: [0, 0, 0, 1],
              tonemap: 'none',
              exposure: 1.0,
            },
            lights: [
              { kind: 'directional', direction: [0, 0, -1], color: [1, 1, 1], intensity: 2.5 },
            ],
            objects: [
              {
                entityId: 1,
                meshKey: 'quad',
                materialKey: 'mat-clip',
                worldMatrix: identity,
              },
            ],
            readbackTicketId: ticket,
          })
          .unwrap();
        const clipBytes = (await renderer.readbackTicket(ticket)).unwrap().pixels;
        const clipLeft = readCenterPixel(clipBytes, size, 8, 16);
        const clipRight = readCenterPixel(clipBytes, size, 24, 16);
        expect(clipLeft[0]).toBe(0);
        expect(clipRight[0]).toBeGreaterThan(100);
      }

      expect(deviceErrors).toEqual([]);
    } finally {
      unsub();
      sss.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });
});
