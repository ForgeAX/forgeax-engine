import { describe, expect, it } from 'vitest';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
  TEXTURE_FORMAT_RGBA8_UNORM,
} from '../index.js';
import { createFroxelVolumetricFogFeature } from '../pipeline/features/froxel-volumetric-fog-feature.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

const QUAD_VERTS = packKernelMeshVertices(
  [-1.2, -1.2, 0, 1.2, -1.2, 0, 1.2, 1.2, 0, -1.2, 1.2, 0],
  [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  [0, 0, 1, 0, 1, 1, 0, 1],
);
const QUAD_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3]);

function makeCamera(pos: readonly [number, number, number] = [0, 0, 3.0]) {
  const view = kernelMat4LookAt(pos, [0, 0, 0], [0, 1, 0], new Float32Array(16));
  const proj = kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 30, new Float32Array(16));
  const viewProj = kernelMat4Multiply(proj, view, new Float32Array(16));
  return {
    viewProj,
    view,
    proj,
    position: pos,
    near: 0.1,
    far: 30,
    clearColor: [0, 0, 0, 1] as const,
    tonemap: 'none' as const,
    exposure: 1.0,
  };
}

function centerRgba(pixels: Uint8Array, size: number): readonly [number, number, number, number] {
  const cx = Math.floor(size / 2);
  const off = (cx * size + cx) * 4;
  return [pixels[off] ?? 0, pixels[off + 1] ?? 0, pixels[off + 2] ?? 0, pixels[off + 3] ?? 0];
}

describe('4-BGL material PSO compilation with 3D volumetric fog (Dawn GPU)', () => {
  it('compiles and renders opaque discard-capable physical t23/t31 4-BGL PSOs without GPU compiler crashes', async () => {
    const deviceErrors: string[] = [];
    const kernel = await createOwnedHeadlessKernel();
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);

    try {
      const size = 64;
      const whiteTex = kernel.assets
        .createTexture(
          { width: 2, height: 2, format: TEXTURE_FORMAT_RGBA8_UNORM, label: 'test.white' },
          new Uint8Array(2 * 2 * 4).fill(255),
        )
        .unwrap();
      const flatNormal = kernel.assets
        .createTexture(
          { width: 2, height: 2, format: TEXTURE_FORMAT_RGBA8_UNORM, label: 'test.normal' },
          new Uint8Array([
            128, 128, 255, 255, 128, 128, 255, 255, 128, 128, 255, 255, 128, 128, 255, 255,
          ]),
        )
        .unwrap();
      const mrTex = kernel.assets
        .createTexture(
          { width: 2, height: 2, format: TEXTURE_FORMAT_RGBA8_UNORM, label: 'test.mr' },
          new Uint8Array([0, 160, 0, 255, 0, 160, 0, 255, 0, 160, 0, 255, 0, 160, 0, 255]),
        )
        .unwrap();

      renderer.ensureMesh({ key: 'quad', vertices: QUAD_VERTS, indices: QUAD_INDICES }).unwrap();
      // Exact trigger for `standard.4bgl-material:0:0:0:0:0:0:t23` opaque PSO:
      // alphaCutoff > 0 (noDiscard=false), clearcoat > 0 (standardPbrOnly=false),
      // albedo + normal + metallicRoughness + occlusion maps (textureMask = 23 = 0b10111).
      renderer
        .ensureMaterial({
          key: 'mat-t23-physical-cutout',
          baseColor: [0.85, 0.55, 0.35, 1.0],
          roughness: 0.45,
          metallic: 0.1,
          clearcoat: 0.4,
          clearcoatRoughness: 0.2,
          alphaCutoff: 0.5,
          baseColorTexId: whiteTex,
          normalTexId: flatNormal,
          metallicRoughnessTexId: mrTex,
          occlusionTexId: whiteTex,
        })
        .unwrap();
      // Also verify t31 (all 5 standard texture slots populated) with discard + extended PBR.
      renderer
        .ensureMaterial({
          key: 'mat-t31-physical-cutout',
          baseColor: [0.4, 0.75, 0.9, 1.0],
          roughness: 0.35,
          metallic: 0.0,
          clearcoat: 0.5,
          alphaCutoff: 0.25,
          baseColorTexId: whiteTex,
          normalTexId: flatNormal,
          metallicRoughnessTexId: mrTex,
          occlusionTexId: whiteTex,
          emissiveTexId: whiteTex,
          emissive: [0.05, 0.05, 0.05],
        })
        .unwrap();

      const camera = makeCamera();
      const lights = [
        {
          kind: 'directional' as const,
          direction: [0.25, -0.35, -0.9] as const,
          color: [1.0, 0.98, 0.95] as const,
          intensity: 2.0,
        },
      ];

      renderer
        .renderFrame({
          width: size,
          height: size,
          camera,
          lights,
          skylight: { skyColor: [0.4, 0.5, 0.65], groundColor: [0.15, 0.15, 0.15], intensity: 0.8 },
          objects: [
            {
              entityId: 1,
              meshKey: 'quad',
              materialKey: 'mat-t23-physical-cutout',
              worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
            },
            {
              entityId: 2,
              meshKey: 'quad',
              materialKey: 'mat-t31-physical-cutout',
              worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -0.5, 1]),
            },
          ],
          readbackTicketId: 9401,
        })
        .unwrap();

      const rb = await renderer.readbackTicket(9401);
      expect(deviceErrors).toEqual([]);
      expect(rb.ok).toBe(true);
      if (rb.ok) {
        const [r, g, b, a] = centerRgba(rb.value.pixels, size);
        expect(a).toBeGreaterThan(200);
        expect(r + g + b).toBeGreaterThan(40);
      }
      kernel.assets.destroyTexture(whiteTex);
      kernel.assets.destroyTexture(flatNormal);
      kernel.assets.destroyTexture(mrTex);
    } finally {
      unsub();
      renderer.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it('preserves 3D froxel volumetric fog in-scattering on forward translucent materials', async () => {
    const deviceErrors: string[] = [];
    const kernel = await createOwnedHeadlessKernel();
    const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const size = 64;
    const vol = createFroxelVolumetricFogFeature(kernel.assets, {
      hdrFormat: 'rgba16float',
      historyPool: renderer.historyPool,
      renderWidth: size,
      renderHeight: size,
    }).unwrap();
    renderer.registerFeature(vol.computeFeature);
    renderer.registerFeature(vol.opaqueCompositeFeature);
    renderer.registerFeature(vol.feature);

    try {
      renderer.ensureMesh({ key: 'quad', vertices: QUAD_VERTS, indices: QUAD_INDICES }).unwrap();
      renderer
        .ensureMaterial({
          key: 'trans-panel',
          baseColor: [0.02, 0.02, 0.02, 0.85],
          roughness: 0.6,
          metallic: 0.0,
          transparent: true,
          depthWrite: false,
          queue: 3000,
        })
        .unwrap();

      const renderWithFog = async (enabled: boolean, ticket: number) => {
        vol.setMedia(
          enabled
            ? [
                {
                  extinction: [0.25, 0.25, 0.25],
                  albedo: [1.0, 0.9, 0.8],
                  anisotropy: 0.0,
                  maxDistance: 30,
                  samplingMode: 3,
                  lightKind: 'directional',
                  lightDirection: [0.0, -0.3, -0.95],
                  lightColor: [1.0, 0.95, 0.85],
                  lightIntensity: 3.0,
                  ambientInscatter: [0.4, 0.35, 0.3],
                },
              ]
            : [],
        );
        renderer
          .renderFrame({
            width: size,
            height: size,
            camera: makeCamera([0, 0, 8.0]),
            volumetricFogMaxDist: enabled ? 30 : 0,
            lights: [
              {
                kind: 'directional',
                direction: [0.0, -0.3, -0.95],
                color: [1.0, 0.95, 0.85],
                intensity: 3.0,
              },
            ],
            objects: [
              {
                entityId: 10,
                meshKey: 'quad',
                materialKey: 'trans-panel',
                worldMatrix: new Float32Array([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
              },
            ],
            readbackTicketId: ticket,
          })
          .unwrap();
        const rb = await renderer.readbackTicket(ticket);
        expect(rb.ok).toBe(true);
        return rb.ok ? centerRgba(rb.value.pixels, size) : ([0, 0, 0, 0] as const);
      };

      const off = await renderWithFog(false, 9410);
      const on = await renderWithFog(true, 9411);
      expect(deviceErrors).toEqual([]);
      expect(on[0] + on[1] + on[2]).toBeGreaterThan(off[0] + off[1] + off[2] + 10);
    } finally {
      unsub();
      vol.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  }, 60_000);
});
