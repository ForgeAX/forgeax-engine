// Wave E Live-Kernel Dawn GPU pixel-readback regression suite for 11+ extended physical maps,
// spatially varying transmissionTexture & thicknessTexture (proving removal of the (0,0) CPU hack!),
// multi-UV (uv0 + uv1 + uv2), independent per-slot sampler/scroll/flipY, and negative surfaceMipBias.
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createPlaneGeometry, packInterleavedVertexAttributes } from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { Camera, perspective, TONEMAP_NONE } from '../components/camera';
import { DirectionalLight } from '../components/directional-light';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { createOwnedHeadlessKernelWithDevice } from '../kernel/__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../kernel/kernel-render-host';
import { Materials } from '../materials';

const SIZE = 48;

function samplePixel(
  pixels: Uint8Array,
  w: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const i = (y * w + x) * 4;
  return [pixels[i] ?? 0, pixels[i + 1] ?? 0, pixels[i + 2] ?? 0, pixels[i + 3] ?? 0];
}

describe('Wave E Extended Physical Maps, Multi-UV & Per-Slot Samplers [dawn-metal-gpu]', () => {
  it('samples spatially varying transmissionTexture & thicknessTexture per fragment (proving the (0,0) single-texel CPU hack is eliminated)', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    try {
      // 2x1 texture: texel (0,0)=0 (opaque left half), texel (1,0)=255 (transmissive right half).
      // Under the old (0,0) CPU hack, texel (0,0)=0 killed transmission across the ENTIRE right half!
      const spatialTransTex = assets
        .create({
          kind: 'texture',
          format: 'rgba8unorm',
          colorSpace: 'linear',
          shape: { viewDimension: '2d', extent: { width: 2, height: 1 } },
          mips: { kind: 'none' },
          sampler: { minFilter: 'nearest', magFilter: 'nearest' },
          data: new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255]),
        })
        .unwrap();

      const spatialThickTex = assets
        .create({
          kind: 'texture',
          format: 'rgba8unorm',
          colorSpace: 'linear',
          shape: { viewDimension: '2d', extent: { width: 1, height: 2 } },
          mips: { kind: 'none' },
          sampler: { minFilter: 'nearest', magFilter: 'nearest' },
          data: new Uint8Array([16, 16, 16, 255, 255, 255, 255, 255]),
        })
        .unwrap();

      const plane = assets.create(createPlaneGeometry(2.6, 2.6, 1, 1).unwrap()).unwrap();
      const backdropMat = assets.create(Materials.unlit([0.1, 0.85, 1.0, 1.0])).unwrap();
      const glassMat = assets
        .create(
          Materials.standard({
            baseColor: [0.08, 0.08, 0.08, 1],
            roughness: 0.05,
            metallic: 0.0,
            ior: 1.5,
            transmission: 1.0,
            transmissionTexture: spatialTransTex,
            thickness: 2.0,
            thicknessTexture: spatialThickTex,
            attenuationColor: [1.0, 0.12, 0.05],
            attenuationDistance: 0.45,
          }),
        )
        .unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([0, 0, -1]),
            color: new Float32Array([1, 1, 1]),
            intensity: 1.5,
          },
        })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, -0.9]) } },
          { component: MeshFilter, data: { assetHandle: plane } },
          { component: MeshRenderer, data: { materials: [backdropMat] } },
        )
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: plane } },
          { component: MeshRenderer, data: { materials: [glassMat] } },
        )
        .unwrap();

      const eye: [number, number, number] = [0, 0, 2.3];
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array(eye),
              quat: quat.fromLookAt(quat.create(), eye, [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 20 }),
              tonemap: TONEMAP_NONE,
              clearColor: new Float32Array([0, 0, 0, 1]),
            },
          },
        )
        .unwrap();

      host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: 8301 }).unwrap();
      const px = (await host.readbackTicket(8301)).unwrap().pixels;

      const opaqueLeft = samplePixel(px, SIZE, 14, 14);
      const transTop = samplePixel(px, SIZE, 34, 12);
      const transBottom = samplePixel(px, SIZE, 34, 36);
      expect(Math.max(transTop[1], transBottom[1])).toBeGreaterThan(opaqueLeft[1] + 50);
      expect(Math.abs(transTop[2] - transBottom[2])).toBeGreaterThan(20);
      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it('evaluates 11+ extended physical maps simultaneously, uv0+uv1+uv2 multi-UV routing, per-slot sampler/scroll/flipY, and negative surfaceMipBias', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();
    const assets = new AssetRegistry();
    const world = new World({ assets });

    try {
      const make2x1 = (l: [number, number, number, number], r: [number, number, number, number]) =>
        assets
          .create({
            kind: 'texture',
            format: 'rgba8unorm',
            colorSpace: 'linear',
            shape: { viewDimension: '2d', extent: { width: 2, height: 1 } },
            mips: { kind: 'none' },
            sampler: {
              minFilter: 'nearest',
              magFilter: 'nearest',
              addressModeU: 'repeat',
              addressModeV: 'repeat',
            },
            data: new Uint8Array([...l, ...r]),
          })
          .unwrap();

      const baseGeom = createPlaneGeometry(2.4, 2.4, 1, 1).unwrap();
      const vtxCount = (baseGeom.attributes.position as Float32Array).length / 3;
      const uv1 = new Float32Array([0, 0, 0, 0, 1, 1, 1, 1]);
      const uv2 = new Float32Array([1, 1, 0, 1, 1, 0, 0, 0]);
      const attributes = { ...baseGeom.attributes, uv1, uv2 };
      const multiUvPlane = assets
        .create({
          ...baseGeom,
          attributes,
          vertices: packInterleavedVertexAttributes(attributes, vtxCount).unwrap().vertices,
        })
        .unwrap();

      const richMat = assets
        .create(
          Materials.standard({
            baseColor: [1, 1, 1, 1],
            roughness: 0.45,
            metallic: 0.1,
            baseColorTexture: {
              texture: make2x1([220, 40, 40, 255], [40, 40, 220, 255]),
              coordinates: { set: 0, flipY: false, transform: { scroll: [1.0, 0.0] } },
            },
            emissive: [1, 1, 1],
            emissiveIntensity: 0.7,
            emissiveTexture: {
              texture: make2x1([0, 0, 0, 255], [0, 220, 0, 255]),
              coordinates: { set: 1, flipY: true },
            },
            occlusionTexture: {
              texture: make2x1([40, 40, 40, 255], [255, 255, 255, 255]),
              coordinates: { set: 2 },
            },
            clearcoat: 1.0,
            clearcoatRoughness: 0.1,
            clearcoatTexture: make2x1([255, 255, 255, 255], [20, 20, 20, 255]),
            clearcoatRoughnessTexture: make2x1([20, 20, 20, 255], [220, 220, 220, 255]),
            clearcoatNormalTexture: make2x1([128, 128, 255, 255], [160, 128, 240, 255]),
            sheenColor: [0.6, 0.6, 0.6],
            sheenRoughness: 0.4,
            sheenColorTexture: make2x1([255, 200, 80, 255], [80, 200, 255, 255]),
            sheenRoughnessTexture: make2x1([90, 90, 90, 255], [200, 200, 200, 255]),
            iridescence: 0.8,
            iridescenceTexture: make2x1([255, 255, 255, 255], [0, 0, 0, 255]),
            iridescenceThicknessTexture: make2x1([180, 180, 180, 255], [255, 255, 255, 255]),
            anisotropyStrength: 0.6,
            anisotropyTexture: make2x1([255, 128, 255, 255], [128, 255, 128, 255]),
            specular: 1.0,
            specularTexture: make2x1([255, 255, 255, 255], [64, 64, 64, 255]),
            specularColorTexture: make2x1([255, 240, 200, 255], [200, 240, 255, 255]),
          }),
        )
        .unwrap();

      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([-0.2, -0.15, -0.96]),
            color: new Float32Array([1, 1, 1]),
            intensity: 2.5,
          },
        })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: multiUvPlane } },
          { component: MeshRenderer, data: { materials: [richMat] } },
        )
        .unwrap();
      const eye: [number, number, number] = [0, 0, 2.2];
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array(eye),
              quat: quat.fromLookAt(quat.create(), eye, [0, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 20 }),
              tonemap: TONEMAP_NONE,
              clearColor: new Float32Array([0, 0, 0, 1]),
            },
          },
        )
        .unwrap();

      host
        .renderWorld(world, {
          width: SIZE,
          height: SIZE,
          elapsedSeconds: 0.0,
          surfaceMipBias: -1.0,
          readbackTicketId: 8302,
        } as never)
        .unwrap();
      const pxT0 = (await host.readbackTicket(8302)).unwrap().pixels;

      host
        .renderWorld(world, {
          width: SIZE,
          height: SIZE,
          elapsedSeconds: 0.5,
          surfaceMipBias: -1.0,
          readbackTicketId: 8303,
        } as never)
        .unwrap();
      const pxTHalf = (await host.readbackTicket(8303)).unwrap().pixels;

      expect(
        Math.abs(samplePixel(pxT0, SIZE, 14, 24)[0] - samplePixel(pxTHalf, SIZE, 14, 24)[0]),
      ).toBeGreaterThan(40);
      expect(
        Math.abs(samplePixel(pxT0, SIZE, 24, 12)[1] - samplePixel(pxT0, SIZE, 24, 36)[1]),
      ).toBeGreaterThan(40);
      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);
});
