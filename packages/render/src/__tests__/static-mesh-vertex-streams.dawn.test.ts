// Restored from 9f09ae2490~1 & adapted to live KernelRenderHost Dawn Metal GPU pixel parity
import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { World } from '@forgeax/engine-ecs';
import {
  createBoxGeometry,
  decodeMeshBinary,
  packInterleavedVertexAttributes,
  packMeshBin,
} from '@forgeax/engine-geometry';
import { quat } from '@forgeax/engine-math';
import { Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';
import { Camera, perspective } from '../components/camera';
import { DirectionalLight } from '../components/directional-light';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { createOwnedHeadlessKernelWithDevice } from '../kernel/__tests__/owned-kernel.fixture';
import { KernelRenderHost } from '../kernel/kernel-render-host';
import { Materials } from '../materials';

it.each([
  'uint16',
  'uint32',
] as const)('produces identical live GPU pixels between interleaved and split static vertex streams with %s indices', async (indexFormat) => {
  const { kernel, native } = await createOwnedHeadlessKernelWithDevice({ validation: true });
  const host = KernelRenderHost.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();

  try {
    const source = createBoxGeometry(1.6, 1.6, 1.6).unwrap();
    const vtxCount = (source.attributes.position as Float32Array).length / 3;
    const color = new Float32Array(vtxCount * 4);
    for (let i = 0; i < vtxCount; i++) {
      color[i * 4] = 0.4;
      color[i * 4 + 1] = 0.7;
      color[i * 4 + 2] = 0.9;
      color[i * 4 + 3] = 1.0;
    }
    const attributes = { ...source.attributes, color };
    const interleavedMesh = {
      ...source,
      attributes,
      vertices: packInterleavedVertexAttributes(attributes, vtxCount).unwrap().vertices,
      indices:
        indexFormat === 'uint16'
          ? new Uint16Array(source.indices ?? [])
          : new Uint32Array(source.indices ?? []),
    };
    const splitCooked = decodeMeshBinary(
      packMeshBin(interleavedMesh, 'box', [], 'static-streams').unwrap(),
      [],
      'native',
    );
    expect(splitCooked?.attributeStorage).toBe('static-streams');

    const renderVariant = async (meshAsset: unknown, ticket: number) => {
      const assets = new AssetRegistry();
      const world = new World({ assets });
      const meshH = assets.create(meshAsset as never).unwrap();
      const matH = assets
        .create(Materials.standard({ baseColor: [1, 1, 1, 1], roughness: 0.5 }))
        .unwrap();
      world
        .spawn({
          component: DirectionalLight,
          data: {
            direction: new Float32Array([-0.4, -0.7, -0.6]),
            color: new Float32Array([1, 1, 1]),
            intensity: 2.4,
          },
        })
        .unwrap();
      world
        .spawn(
          {
            component: Transform,
            data: {
              pos: new Float32Array([0, 0, 0]),
              quat: quat.fromEuler(quat.create(), 0.35, 0.55, 0),
            },
          },
          { component: MeshFilter, data: { assetHandle: meshH } },
          { component: MeshRenderer, data: { materials: [matH] } },
        )
        .unwrap();
      const eye: [number, number, number] = [0, 0, 3.6];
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
              ...perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 50 }),
              clearColor: new Float32Array([0, 0, 0, 1]),
            },
          },
        )
        .unwrap();
      host.renderWorld(world, { width: 48, height: 48, readbackTicketId: ticket }).unwrap();
      return (await host.readbackTicket(ticket)).unwrap().pixels;
    };

    const pxInterleaved = await renderVariant(
      interleavedMesh,
      indexFormat === 'uint16' ? 7201 : 7203,
    );
    const pxSplit = await renderVariant(splitCooked, indexFormat === 'uint16' ? 7202 : 7204);
    let maxDiff = 0;
    for (let i = 0; i < pxInterleaved.length; i++) {
      maxDiff = Math.max(maxDiff, Math.abs((pxInterleaved[i] ?? 0) - (pxSplit[i] ?? 0)));
    }
    expect(maxDiff).toBeLessThanOrEqual(1);
    expect(await native.popErrorScope()).toBeNull();
  } finally {
    host.dispose();
    kernel.dispose();
  }
}, 60_000);
