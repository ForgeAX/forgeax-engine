import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import { createBoxGeometry, createMeshBuilder } from '@forgeax/engine-geometry';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { Transform } from '@forgeax/engine-scene';
import type { MeshAsset, TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Camera, perspective } from '../../components/camera';
import {
  DirectionalLight,
  Instances,
  Materials,
  MeshFilter,
  MeshRenderer,
  ShadowParticipation,
} from '../../index';
import { KernelRenderHost } from '../kernel-render-host';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture';

function makeHalfAlphaTexture(): TextureAsset {
  const width = 4;
  const height = 4;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const opaque = x < 2;
      data[idx] = 90;
      data[idx + 1] = 180;
      data[idx + 2] = 60;
      data[idx + 3] = opaque ? 255 : 0;
    }
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width, height } },
    format: 'rgba8unorm-srgb',
    colorSpace: 'srgb',
    mips: { kind: 'none' },
    data,
  };
}

function makeFlatHorizontalQuad(size: number): MeshAsset {
  const h = size * 0.5;
  const pos = new Float32Array([-h, 0, -h, h, 0, -h, h, 0, h, -h, 0, h]);
  const uv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const b = createMeshBuilder();
  b.appendVertices({ position: pos, uv }).unwrap();
  b.appendIndices([0, 2, 1, 0, 3, 2]).unwrap();
  b.addSubmesh({ indexOffset: 0, indexCount: 6, materialSlot: 0 }).unwrap();
  return b.build().unwrap();
}

function writeTranslation(buf: Float32Array, index: number, x: number, y: number, z: number): void {
  const o = index * 16;
  buf[o] = 1;
  buf[o + 5] = 1;
  buf[o + 10] = 1;
  buf[o + 12] = x;
  buf[o + 13] = y;
  buf[o + 14] = z;
  buf[o + 15] = 1;
}

function sampleLuma(pixels: Uint8Array, width: number, x: number, y: number): number {
  const idx = (y * width + x) * 4;
  return (
    ((pixels[idx] ?? 0) * 0.2126 +
      (pixels[idx + 1] ?? 0) * 0.7152 +
      (pixels[idx + 2] ?? 0) * 0.0722) /
    255
  );
}

describe('ECS Instances + shadowAlphaMode:texture CSM regression', { timeout: 120_000 }, () => {
  it.skipIf(process.env.FORGEAX_SKIP_DAWN === '1')(
    'preserves CSM shadows for both opaque casters and GPU-batched Instances with shadowAlphaMode:texture',
    async () => {
      const deviceErrors: string[] = [];
      const kernel = await createOwnedHeadlessKernel();
      const unsub = kernel.onDeviceError((msg) => deviceErrors.push(msg));
      const host = KernelRenderHost.create(kernel, {
        renderPlugins: [standard3dBrowserPlugin()],
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      const assets = new AssetRegistry();
      const world = new World({ assets });
      try {
        const q = Math.SQRT1_2;
        world
          .spawn(
            { component: Transform, data: { pos: [0, 16, 0], quat: [-q, 0, 0, q] } },
            {
              component: Camera,
              data: {
                ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 200 }),
                clearColor: Float32Array.of(0, 0, 0, 1),
              },
            },
          )
          .unwrap();

        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: Float32Array.of(-0.6, -0.8, 0.0),
              color: Float32Array.of(1, 1, 1),
              intensity: 2.5,
              castShadow: true,
              cascadeCount: 3,
              shadowDistance: 40,
            },
          })
          .unwrap();

        const groundMesh = assets.create(makeFlatHorizontalQuad(40)).unwrap();
        const boxMesh = assets.create(createBoxGeometry(2, 2, 2).unwrap()).unwrap();
        const smallBoxMesh = assets.create(createBoxGeometry(0.5, 0.5, 0.5).unwrap()).unwrap();
        const quadMesh = assets.create(makeFlatHorizontalQuad(2)).unwrap();
        const halfAlphaTex = assets.create(makeHalfAlphaTexture()).unwrap();

        const groundMat = assets
          .create(
            Materials.standard({ baseColor: [0.8, 0.8, 0.8, 1], roughness: 0.9, metallic: 0 }),
          )
          .unwrap();
        const opaqueMat = assets
          .create(
            Materials.standard({ baseColor: [0.5, 0.5, 0.5, 1], roughness: 0.8, metallic: 0 }),
          )
          .unwrap();
        // Wave E Tier-1 two-sided-foliage with shadowAlphaMode:'texture' and low baseColor.a.
        const foliageMat = assets
          .create(
            Materials.surface({
              shadingModel: 'two-sided-foliage',
              baseColor: [0.35, 0.55, 0.25, 0.15],
              roughness: 0.75,
              metallic: 0,
              alphaCutoff: 0.42,
              shadowAlphaMode: 'texture',
              cullMode: 'none',
              baseColorTexture: { texture: halfAlphaTex },
            }),
          )
          .unwrap();
        // Standard material with shadowAlphaMode:'texture' and low baseColor.a.
        const stdTexShadowMat = assets
          .create(
            Materials.standard({
              baseColor: [0.4, 0.6, 0.3, 0.15],
              roughness: 0.8,
              metallic: 0,
              alphaCutoff: 0.42,
              shadowAlphaMode: 'texture',
              cullMode: 'none',
              baseColorTexture: { texture: halfAlphaTex },
            }),
          )
          .unwrap();

        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 0] } },
            { component: MeshFilter, data: { assetHandle: groundMesh } },
            { component: MeshRenderer, data: { materials: [groundMat] } },
            { component: ShadowParticipation, data: { cast: false, receive: true } },
          )
          .unwrap();

        // Regular opaque caster at (3, 2, -2) -> shadow around (1.2, 0, -2)
        world
          .spawn(
            { component: Transform, data: { pos: [3, 2, -2] } },
            { component: MeshFilter, data: { assetHandle: boxMesh } },
            { component: MeshRenderer, data: { materials: [opaqueMat] } },
            { component: ShadowParticipation, data: { cast: true, receive: true } },
          )
          .unwrap();

        // GPU-batched Instances (>32 instances) with outward-normal geometry + shadowAlphaMode:'texture'
        // parked at z in [-7.5, -5.5] so any exploded vertex normals would collapse the entire CSM map.
        const canopyCount = 48;
        const canopyTransforms = new Float32Array(canopyCount * 16);
        for (let i = 0; i < canopyCount; i++) {
          const col = i % 12;
          const row = Math.floor(i / 12);
          writeTranslation(canopyTransforms, i, -5.5 + col * 0.9, 2.0, -7.5 + row * 0.6);
        }
        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 0] } },
            { component: MeshFilter, data: { assetHandle: smallBoxMesh } },
            { component: MeshRenderer, data: { materials: [foliageMat] } },
            { component: Instances, data: { transforms: canopyTransforms } },
            { component: ShadowParticipation, data: { cast: true, receive: true } },
          )
          .unwrap();

        // Instanced alpha-masked foliage quads at (3, 2, 2) -> opaque half casts at x=1.0, alpha half at x=2.0
        const leafTransforms = new Float32Array(2 * 16);
        writeTranslation(leafTransforms, 0, 3, 2, 2);
        writeTranslation(leafTransforms, 1, 3, 2, 5.5);
        world
          .spawn(
            { component: Transform, data: { pos: [0, 0, 0] } },
            { component: MeshFilter, data: { assetHandle: quadMesh } },
            { component: MeshRenderer, data: { materials: [foliageMat] } },
            { component: Instances, data: { transforms: leafTransforms } },
            { component: ShadowParticipation, data: { cast: true, receive: true } },
          )
          .unwrap();

        // Standard material with shadowAlphaMode:'texture' at (-2, 2, 2) -> opaque half at x=-4.0, alpha half at x=-3.0
        world
          .spawn(
            { component: Transform, data: { pos: [-2, 2, 2] } },
            { component: MeshFilter, data: { assetHandle: quadMesh } },
            { component: MeshRenderer, data: { materials: [stdTexShadowMat] } },
            { component: ShadowParticipation, data: { cast: true, receive: true } },
          )
          .unwrap();

        const size = 128;
        for (let i = 0; i < 2; i++) {
          host.renderWorld(world, { width: size, height: size, tonemap: 'none' }).unwrap();
        }
        host
          .renderWorld(world, {
            width: size,
            height: size,
            tonemap: 'none',
            readbackTicketId: 7902,
          })
          .unwrap();
        const { pixels } = (await host.readbackTicket(7902)).unwrap();

        const worldToPx = (wx: number, wz: number): [number, number] => {
          const halfSpan = 16 * Math.tan(Math.PI / 6);
          const px = Math.round(((wx + halfSpan) / (2 * halfSpan)) * (size - 1));
          const py = Math.round(((wz + halfSpan) / (2 * halfSpan)) * (size - 1));
          return [px, py];
        };

        const openLit = sampleLuma(pixels, size, ...worldToPx(-6, 6));
        const opaqueShadow = sampleLuma(pixels, size, ...worldToPx(1.2, -2));
        const instFoliageOpaqueHalf = sampleLuma(pixels, size, ...worldToPx(1.0, 2));
        const instFoliageAlphaHalf = sampleLuma(pixels, size, ...worldToPx(2.0, 2));
        const stdTexOpaqueHalf = sampleLuma(pixels, size, ...worldToPx(-4.0, 2));
        const stdTexAlphaHalf = sampleLuma(pixels, size, ...worldToPx(-3.0, 2));

        expect(deviceErrors).toEqual([]);
        expect(openLit).toBeGreaterThan(0.35);
        expect(opaqueShadow).toBeLessThan(0.05);
        expect(instFoliageOpaqueHalf).toBeLessThan(0.05);
        expect(instFoliageAlphaHalf).toBeGreaterThan(0.35);
        expect(stdTexOpaqueHalf).toBeLessThan(0.05);
        expect(stdTexAlphaHalf).toBeGreaterThan(0.35);
      } finally {
        unsub();
        host.dispose();
        kernel.dispose();
      }
    },
  );
});
