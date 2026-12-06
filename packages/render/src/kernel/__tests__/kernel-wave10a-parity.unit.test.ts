// Wave 10A parity tests on real NativeRenderKernel (Metal/Vulkan/DX12):
//   1. Triplanar world/object projection on UV-less geometry & object-space normal cofactor decode
//   2. Unlit Matcap & view-space Normal shading modes
//   3. Energy-conserving thin-walled diffuse transmission (back-lit mask + white furnace)

import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  createBoxGeometry,
  createPlaneGeometry,
  createSphereGeometry,
  packInterleavedVertexAttributes,
} from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import {
  createNativeRenderKernel,
  isNativeRenderKernelAvailable,
} from '@forgeax/engine-render-kernel/native';
import { Transform } from '@forgeax/engine-scene';
import type { MeshAsset, TextureAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Camera, orthographic, perspective } from '../../components/camera';
import { DirectionalLight } from '../../components/directional-light';
import { MeshFilter } from '../../components/mesh-filter';
import { MeshRenderer } from '../../components/mesh-renderer';
import { ShadowParticipation } from '../../components/shadow-participation';
import { Skylight } from '../../components/skylight';
import { Materials } from '../../materials';
import { createKernelRenderHost } from '../kernel-render-host';

const describeNative = isNativeRenderKernelAvailable() ? describe : describe.skip;

function makeRgbaTexture(
  size: number,
  colorSpace: 'srgb' | 'linear',
  pixelAt: (u: number, v: number) => readonly [number, number, number, number],
): TextureAsset {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixelAt((x + 0.5) / size, (y + 0.5) / size);
      const i = (y * size + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = a;
    }
  }
  return {
    kind: 'texture',
    shape: { viewDimension: '2d', extent: { width: size, height: size } },
    format: colorSpace === 'srgb' ? 'rgba8unorm-srgb' : 'rgba8unorm',
    data,
    colorSpace,
    mips: { kind: 'none' },
  };
}

function stripMeshUvs(mesh: MeshAsset): MeshAsset {
  const pos = mesh.attributes.position as Float32Array;
  const vertexCount = pos.length / 3;
  const attributes = { ...mesh.attributes, uv: new Float32Array(vertexCount * 2) };
  const packed = packInterleavedVertexAttributes(attributes, vertexCount).unwrap();
  return { ...mesh, attributes, vertices: packed.vertices };
}

function patchStats(pixels: Uint8Array, w: number, x0: number, y0: number, x1: number, y1: number) {
  let r = 0;
  let g = 0;
  let b = 0;
  const lumas: number[] = [];
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 4;
      const pr = (pixels[i] ?? 0) / 255;
      const pg = (pixels[i + 1] ?? 0) / 255;
      const pb = (pixels[i + 2] ?? 0) / 255;
      r += pr;
      g += pg;
      b += pb;
      lumas.push(0.299 * pr + 0.587 * pg + 0.114 * pb);
    }
  }
  const n = Math.max(1, lumas.length);
  const mr = r / n;
  const mg = g / n;
  const mb = b / n;
  const luma = 0.299 * mr + 0.587 * mg + 0.114 * mb;
  const std = Math.sqrt(lumas.reduce((acc, v) => acc + (v - luma) ** 2, 0) / n);
  return { r: mr, g: mg, b: mb, luma, std };
}

describeNative(
  'KernelRenderHost Wave 10A parity (material variants + diffuse transmission)',
  () => {
    it('renders triplanar world/object boxes on zero-UV meshes and flat-shaded object-space normals', async () => {
      const kernel = createNativeRenderKernel({ width: 160, height: 120, headless: true }).unwrap();
      const host = createKernelRenderHost(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      try {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        const checker = assets
          .create(
            makeRgbaTexture(32, 'srgb', (u, v) => {
              const cell = (Math.floor(u * 4) + Math.floor(v * 4)) & 1;
              return cell === 0 ? [240, 235, 225, 255] : [25, 35, 55, 255];
            }),
          )
          .unwrap();
        const objPlusX = assets
          .create(makeRgbaTexture(4, 'linear', () => [255, 128, 128, 255]))
          .unwrap();
        const boxMesh = assets
          .create(stripMeshUvs(createBoxGeometry(1.4, 1.4, 1.4).unwrap()))
          .unwrap();
        const sphereMesh = assets.create(createSphereGeometry(0.9, 32, 24).unwrap()).unwrap();
        const triMat = assets
          .create(
            Materials.standard({
              baseColor: [1, 1, 1, 1],
              metallic: 0,
              roughness: 0.5,
              baseColorTexture: checker,
              triplanar: { space: 'object', sharpness: 4 },
            }),
          )
          .unwrap();
        const objNormMat = assets
          .create(
            Materials.standard({
              baseColor: [0.85, 0.85, 0.85, 1],
              metallic: 0,
              roughness: 1,
              specular: 0,
              normalTexture: objPlusX,
              normalMapSpace: 'object',
            }),
          )
          .unwrap();

        world
          .spawn(
            {
              component: Transform,
              data: {
                pos: [-1.4, 0, 0],
                quat: quat.fromEuler(quat.create(), 0.4, 0.55, 0, 'XYZ'),
                scale: [1, 1, 1],
              },
            },
            { component: MeshFilter, data: { assetHandle: boxMesh } },
            { component: MeshRenderer, data: { materials: [triMat] } },
          )
          .unwrap();
        const sphere = world
          .spawn(
            {
              component: Transform,
              data: {
                pos: [1.4, 0, 0],
                quat: quat.fromAxisAngle(quat.create(), [0, 1, 0], -Math.PI / 2),
                scale: [1, 1.15, 0.8],
              },
            },
            { component: MeshFilter, data: { assetHandle: sphereMesh } },
            { component: MeshRenderer, data: { materials: [objNormMat] } },
          )
          .unwrap();
        world
          .addComponent(sphere, { component: ShadowParticipation, data: { receive: false } })
          .unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: {
              castShadow: false,
              direction: [0.2, -0.3, -0.9],
              color: [1, 1, 1],
              intensity: 2,
            },
          })
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 6], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            {
              component: Camera,
              data: orthographic({
                left: -3.2,
                right: 3.2,
                bottom: -2.4,
                top: 2.4,
                near: 0.1,
                far: 20,
              }),
            },
          )
          .unwrap();

        host.renderWorld(world, { width: 160, height: 120, readbackTicketId: 101 }).unwrap();
        const rb = (await host.readbackTicket(101)).unwrap();

        const triPatch = patchStats(rb.pixels, 160, 32, 46, 58, 74);
        expect(triPatch.std).toBeGreaterThan(0.06);

        const leftFace = patchStats(rb.pixels, 160, 102, 56, 108, 64);
        const rightFace = patchStats(rb.pixels, 160, 122, 56, 128, 64);
        expect(leftFace.luma).toBeGreaterThan(0.2);
        expect(Math.abs(leftFace.luma - rightFace.luma)).toBeLessThan(0.02);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });

    it('renders Matcap and view-space Normal unlit shading modes accurately', async () => {
      const kernel = createNativeRenderKernel({ width: 160, height: 120, headless: true }).unwrap();
      const host = createKernelRenderHost(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      try {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        const matcapTex = assets
          .create(
            makeRgbaTexture(32, 'srgb', (u, v) => {
              const x = u * 2 - 1;
              const y = 1 - v * 2;
              const r = Math.round(Math.max(0, Math.min(1, 0.55 - 0.45 * x)) * 255);
              const g = Math.round(Math.max(0, Math.min(1, 0.45 + 0.45 * y)) * 255);
              const b = Math.round(Math.max(0, Math.min(1, 0.55 + 0.45 * x)) * 255);
              return [r, g, b, 255];
            }),
          )
          .unwrap();
        const sphereMesh = assets.create(createSphereGeometry(1, 32, 24).unwrap()).unwrap();
        const matcapMat = assets.create(Materials.matcap(matcapTex)).unwrap();
        const normalMat = assets.create(Materials.normal()).unwrap();

        world
          .spawn(
            {
              component: Transform,
              data: { pos: [-1.4, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            { component: MeshFilter, data: { assetHandle: sphereMesh } },
            { component: MeshRenderer, data: { materials: [matcapMat] } },
          )
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [1.4, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            { component: MeshFilter, data: { assetHandle: sphereMesh } },
            { component: MeshRenderer, data: { materials: [normalMat] } },
          )
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 6], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            {
              component: Camera,
              data: orthographic({
                left: -3.2,
                right: 3.2,
                bottom: -2.4,
                top: 2.4,
                near: 0.1,
                far: 20,
              }),
            },
          )
          .unwrap();

        host.renderWorld(world, { width: 160, height: 120, readbackTicketId: 102 }).unwrap();
        const rb = (await host.readbackTicket(102)).unwrap();

        const mcLeft = patchStats(rb.pixels, 160, 26, 57, 32, 63);
        const mcRight = patchStats(rb.pixels, 160, 58, 57, 64, 63);
        expect(mcLeft.r).toBeGreaterThan(mcLeft.b + 0.1);
        expect(mcRight.b).toBeGreaterThan(mcRight.r + 0.1);

        const nLeft = patchStats(rb.pixels, 160, 96, 57, 102, 63);
        const nRight = patchStats(rb.pixels, 160, 128, 57, 134, 63);
        const nCenter = patchStats(rb.pixels, 160, 112, 57, 118, 63);
        expect(nRight.r).toBeGreaterThan(nLeft.r + 0.2);
        expect(nCenter.b).toBeGreaterThan(nCenter.r + 0.1);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });

    it('conserves white-furnace energy and back-lights thin foliage with diffuse transmission', async () => {
      const kernel = createNativeRenderKernel({ width: 160, height: 100, headless: true }).unwrap();
      const host = createKernelRenderHost(kernel, {
        headless: true,
        outputFormat: 'rgba8unorm',
      }).unwrap();
      try {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        const planeMesh = assets.create(createPlaneGeometry(1.6, 2.0).unwrap()).unwrap();
        const opaqueMat = assets
          .create(Materials.standard({ baseColor: [1, 1, 1, 1], metallic: 0, roughness: 0.65 }))
          .unwrap();
        const transMat = assets
          .create(
            Materials.standard({
              baseColor: [1, 1, 1, 1],
              metallic: 0,
              roughness: 0.65,
              diffuseTransmission: 0.5,
              diffuseTransmissionColor: [1, 1, 1],
            }),
          )
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [-1.1, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            { component: MeshFilter, data: { assetHandle: planeMesh } },
            { component: MeshRenderer, data: { materials: [opaqueMat] } },
          )
          .unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [1.1, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            { component: MeshFilter, data: { assetHandle: planeMesh } },
            { component: MeshRenderer, data: { materials: [transMat] } },
          )
          .unwrap();
        world.spawn({ component: Skylight, data: { color: [1, 1, 1], intensity: 0.35 } }).unwrap();
        world
          .spawn(
            {
              component: Transform,
              data: { pos: [0, 0, 6], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
            },
            {
              component: Camera,
              data: perspective({ fov: Math.PI / 4, aspect: 160 / 100, near: 0.1, far: 30 }),
            },
          )
          .unwrap();

        host.renderWorld(world, { width: 160, height: 100, readbackTicketId: 103 }).unwrap();
        const rb = (await host.readbackTicket(103)).unwrap();

        const control = patchStats(rb.pixels, 160, 44, 42, 56, 58);
        const halfTrans = patchStats(rb.pixels, 160, 104, 42, 116, 58);
        expect(control.luma).toBeGreaterThan(0.4);
        expect(Math.abs(control.luma - halfTrans.luma)).toBeLessThan(0.02);
      } finally {
        host.dispose();
        kernel.dispose();
      }
    });
  },
);
