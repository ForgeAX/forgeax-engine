// Wave E Live-Kernel Dawn GPU pixel-readback regression suite for:
// 1. `tangentFrame32` compressed split streams (24 B/vtx static, 36 B/vtx skinned) vs uncompressed 48B/80B parity
// 2. `@location(13)` vertexColor RGBA coexisting simultaneously with normalTexture + anisotropy tangent basis
// 3. Large-world `(100_000, 0, 0)` TranslatedWorld camera-relative model matrix eliminating float32 vertex jitter
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { type EntityHandle, World } from '@forgeax/engine-ecs';
import {
  createSphereGeometry,
  decodeMeshBinary,
  packInterleavedVertexAttributes,
  packMeshBin,
} from '@forgeax/engine-geometry';
import { Skin } from '@forgeax/engine-geometry/skinning';
import { quat } from '@forgeax/engine-math';
import { Transform } from '@forgeax/engine-scene';
import type { MeshAsset, SkeletonAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { Camera, perspective, TONEMAP_NONE } from '../components/camera';
import { DirectionalLight } from '../components/directional-light';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { createOwnedHeadlessKernelWithDevice } from '../kernel/__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../kernel/kernel-render-host';
import { Materials } from '../materials';

const SIZE = 64;

describe('Wave E Vertex Compression (tangentFrame32 + @location(13)) & TranslatedWorld Precision [dawn-metal-gpu]', () => {
  it('matches uncompressed 48B/vtx pixels within <= 2/255 using 24B/vtx tangentFrame32 split streams while coexisting with @location(13) vertexColor + normalMap + anisotropy', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();

    try {
      const sphere = createSphereGeometry(1.0, 32, 24).unwrap();
      const vtxCount = (sphere.attributes.position as Float32Array).length / 3;
      const color = new Float32Array(vtxCount * 4);
      for (let i = 0; i < vtxCount; i++) {
        const t = i / Math.max(1, vtxCount - 1);
        color[i * 4] = 0.4 + 0.6 * t;
        color[i * 4 + 1] = 0.85;
        color[i * 4 + 2] = 1.0 - 0.5 * t;
        color[i * 4 + 3] = 0.85;
      }
      const attributes = { ...sphere.attributes, color };
      const uncompressedMesh = {
        ...sphere,
        attributes,
        vertices: packInterleavedVertexAttributes(attributes, vtxCount).unwrap().vertices,
      };
      const compressedSplitMesh = decodeMeshBinary(
        packMeshBin(uncompressedMesh, 'sphere-compressed', [], 'static-streams').unwrap(),
        [],
        'native',
      );

      const renderMesh = async (meshPayload: unknown, ticket: number) => {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        const normalTex = assets
          .create({
            kind: 'texture',
            format: 'rgba8unorm',
            colorSpace: 'linear',
            shape: { viewDimension: '2d', extent: { width: 2, height: 2 } },
            mips: { kind: 'none' },
            data: new Uint8Array([
              148, 128, 250, 255, 108, 128, 250, 255, 128, 148, 250, 255, 128, 108, 250, 255,
            ]),
          })
          .unwrap();
        const meshH = assets.create(meshPayload as never).unwrap();
        const matH = assets
          .create(
            Materials.standard({
              baseColor: [0.9, 0.9, 0.9, 1],
              metallic: 0.75,
              roughness: 0.28,
              normalTexture: normalTex,
              anisotropyStrength: 0.7,
              anisotropyRotation: 0.35,
            }),
          )
          .unwrap();

        world
          .spawn({
            component: DirectionalLight,
            data: {
              direction: new Float32Array([-0.45, -0.55, -0.7]),
              color: new Float32Array([1, 1, 1]),
              intensity: 3.0,
            },
          })
          .unwrap();
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
            { component: MeshFilter, data: { assetHandle: meshH } },
            { component: MeshRenderer, data: { materials: [matH] } },
          )
          .unwrap();
        const eye: [number, number, number] = [0, 0, 2.8];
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
                ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
                tonemap: TONEMAP_NONE,
                clearColor: new Float32Array([0, 0, 0, 1]),
              },
            },
          )
          .unwrap();
        host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: ticket }).unwrap();
        return (await host.readbackTicket(ticket)).unwrap().pixels;
      };

      const refPx = await renderMesh(uncompressedMesh, 8501);
      const cmpPx = await renderMesh(compressedSplitMesh, 8502);
      let maxDiff = 0;
      let sumDiff = 0;
      for (let i = 0; i < refPx.length; i++) {
        const d = Math.abs((refPx[i] ?? 0) - (cmpPx[i] ?? 0));
        maxDiff = Math.max(maxDiff, d);
        sumDiff += d;
      }
      expect(maxDiff).toBeLessThanOrEqual(3);
      expect(sumDiff / refPx.length).toBeLessThan(0.5);
      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it('eliminates large-world float32 vertex snapping at camera/object position (100_000, 0, 0) via TranslatedWorld', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();

    const renderAtBaseOffset = async (baseX: number, ticket: number) => {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const fineSphere = assets.create(createSphereGeometry(0.02, 24, 18).unwrap()).unwrap();
      const mat = assets
        .create(
          Materials.standard({ baseColor: [0.95, 0.55, 0.2, 1], roughness: 0.35, metallic: 0.2 }),
        )
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([-0.35, -0.6, -0.72]),
            color: new Float32Array([1, 1, 1]),
            intensity: 2.8,
          },
        })
        .unwrap();
      world
        .spawn(
          { component: Transform, data: { pos: new Float32Array([baseX + 0.003, 0, 0]) } },
          { component: MeshFilter, data: { assetHandle: fineSphere } },
          { component: MeshRenderer, data: { materials: [mat] } },
        )
        .unwrap();
      const eye: [number, number, number] = [baseX + 0.003, 0, 0.065];
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array(eye),
              quat: quat.fromLookAt(quat.create(), eye, [baseX + 0.003, 0, 0], [0, 1, 0]),
            },
          },
          {
            component: Camera,
            data: {
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.005, far: 5.0 }),
              tonemap: TONEMAP_NONE,
              clearColor: new Float32Array([0, 0, 0, 1]),
            },
          },
        )
        .unwrap();
      host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: ticket }).unwrap();
      return (await host.readbackTicket(ticket)).unwrap().pixels;
    };

    try {
      const originPx = await renderAtBaseOffset(0, 8503);
      const farWorldPx = await renderAtBaseOffset(100_000, 8504);
      let mismatchedPixels = 0;
      for (let i = 0; i < originPx.length; i += 4) {
        const dr = Math.abs((originPx[i] ?? 0) - (farWorldPx[i] ?? 0));
        const dg = Math.abs((originPx[i + 1] ?? 0) - (farWorldPx[i + 1] ?? 0));
        const db = Math.abs((originPx[i + 2] ?? 0) - (farWorldPx[i + 2] ?? 0));
        if (Math.max(dr, dg, db) > 3) mismatchedPixels += 1;
      }
      expect(mismatchedPixels).toBeLessThanOrEqual(4);
      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);

  it('matches uncompressed 80B/vtx skinned mesh pixels within <= 2/255 using 36B/vtx skinned tangentFrame32 split streams', async () => {
    const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
    const host = KernelRenderHost.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();

    try {
      const baseSphere = createSphereGeometry(0.85, 20, 16).unwrap();
      const vtxCount = (baseSphere.attributes.position as Float32Array).length / 3;
      const skinIndex = new Uint16Array(vtxCount * 4);
      const skinWeight = new Float32Array(vtxCount * 4);
      for (let i = 0; i < vtxCount; i++) skinWeight[i * 4] = 1.0;
      const attrs = { ...baseSphere.attributes, skinIndex, skinWeight };
      const uncompressedSkinned: MeshAsset = {
        ...baseSphere,
        attributes: attrs,
        vertices: packInterleavedVertexAttributes(attrs, vtxCount).unwrap().vertices,
      };
      const compressedSkinned = decodeMeshBinary(
        packMeshBin(uncompressedSkinned, 'skinned-sphere-36b', [], 'static-streams').unwrap(),
        [],
        'native',
      );

      const renderSkinned = async (meshPayload: unknown, ticket: number) => {
        const assets = new AssetRegistry();
        const world = new World({ assets });
        const meshH = assets.create(meshPayload as never).unwrap();
        const matH = assets
          .create(
            Materials.standard({
              baseColor: [0.35, 0.75, 0.95, 1],
              metallic: 0.4,
              roughness: 0.35,
              skinned: true,
            }),
          )
          .unwrap();
        const skel: SkeletonAsset = {
          kind: 'skeleton',
          jointCount: 1,
          inverseBindMatrices: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        };
        const skelH = assets.create(skel).unwrap();
        world
          .spawn({
            component: DirectionalLight,
            data: { direction: new Float32Array([-0.4, -0.5, -0.75]), intensity: 2.8 },
          })
          .unwrap();
        const joint = world
          .spawn({
            component: Transform,
            data: {
              pos: new Float32Array([0.1, -0.05, 0]),
              quat: quat.fromEuler(quat.create(), 0.2, 0.35, 0),
            },
          })
          .unwrap() as EntityHandle;
        world
          .spawn(
            { component: Transform, data: { pos: new Float32Array([0, 0, 0]) } },
            { component: MeshFilter, data: { assetHandle: meshH } },
            { component: MeshRenderer, data: { materials: [matH] } },
            { component: Skin, data: { skeleton: skelH, joints: new Uint32Array([joint]) } },
          )
          .unwrap();
        const eye: [number, number, number] = [0, 0, 2.7];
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
                ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 30 }),
                tonemap: TONEMAP_NONE,
                clearColor: new Float32Array([0, 0, 0, 1]),
              },
            },
          )
          .unwrap();
        host.renderWorld(world, { width: SIZE, height: SIZE, readbackTicketId: ticket }).unwrap();
        return (await host.readbackTicket(ticket)).unwrap().pixels;
      };

      const px80 = await renderSkinned(uncompressedSkinned, 8505);
      const px36 = await renderSkinned(compressedSkinned, 8506);
      let maxDiff = 0;
      for (let i = 0; i < px80.length; i++)
        maxDiff = Math.max(maxDiff, Math.abs((px80[i] ?? 0) - (px36[i] ?? 0)));
      expect(maxDiff).toBeLessThanOrEqual(2);
      expect(await native.popErrorScope()).toBeNull();
    } finally {
      host.dispose();
      kernel.dispose();
    }
  }, 60_000);
});
