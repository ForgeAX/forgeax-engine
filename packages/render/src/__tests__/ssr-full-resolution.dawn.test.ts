import {
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
} from '@forgeax/engine-render-kernel';
import { expect, it } from 'vitest';
import { createOwnedHeadlessKernel } from '../kernel/__tests__/owned-kernel.fixture';

function makeQuad(halfW: number, halfH: number) {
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

function makeFloor(halfW: number, halfD: number) {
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

it('traces deferred HZB SSR with previous-frame scene color history over real Dawn GPU', async () => {
  const kernel = await createOwnedHeadlessKernel();
  const renderer = KernelStandardSceneRenderer.create(kernel, {
    headless: true,
    outputFormat: 'rgba8unorm',
  }).unwrap();

  try {
    renderer.ensureMesh({ key: 'floor', ...makeFloor(4, 4) }).unwrap();
    renderer.ensureMesh({ key: 'beacon', ...makeQuad(1.5, 1.0) }).unwrap();
    renderer
      .ensureMaterial({
        key: 'mirror',
        baseColor: [0.95, 0.95, 0.95, 1],
        roughness: 0.05,
        metallic: 1.0,
      })
      .unwrap();
    renderer
      .ensureMaterial({
        key: 'redWall',
        baseColor: [1.0, 0.05, 0.05, 1],
        emissive: [2.0, 0.05, 0.05],
        roughness: 0.9,
      })
      .unwrap();

    const view = new Float32Array(16);
    const proj = new Float32Array(16);
    const viewProj = new Float32Array(16);
    kernelMat4LookAt([0, 1.2, 4.5], [0, 0.3, 0], [0, 1, 0], view);
    kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 100, proj);
    kernelMat4Multiply(proj, view, viewProj);

    const objects = [
      {
        entityId: 1,
        meshKey: 'floor',
        materialKey: 'mirror',
        worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      },
      {
        entityId: 2,
        meshKey: 'beacon',
        materialKey: 'redWall',
        worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, -1.5, 1]),
      },
    ];

    const renderFrames = async (ssrEnabled: boolean, ticket: number) => {
      for (let f = 0; f < 4; f++) {
        renderer
          .renderFrame({
            width: 64,
            height: 64,
            deferredPath: true,
            deferredSsr: ssrEnabled
              ? { enabled: true, maxDistance: 15, thickness: 0.15, maxRoughness: 0.5 }
              : undefined,
            camera: {
              view,
              proj,
              viewProj,
              near: 0.1,
              far: 100,
              position: [0, 1.2, 4.5],
              clearColor: [0, 0, 0, 1],
              tonemap: 'none',
              exposure: 1,
            },
            lights: [],
            objects,
            readbackTicketId: f === 3 ? ticket : undefined,
          })
          .unwrap();
      }
      return (await renderer.readbackTicket(ticket)).unwrap();
    };

    const offImg = await renderFrames(false, 7201);
    const onImg = await renderFrames(true, 7202);

    let offRed = 0;
    let onRed = 0;
    for (let y = 42; y < 56; y++) {
      for (let x = 20; x < 44; x++) {
        const off = (y * 64 + x) * 4;
        offRed += offImg.pixels[off] ?? 0;
        onRed += onImg.pixels[off] ?? 0;
      }
    }
    expect(onRed).toBeGreaterThan(offRed + 300);
  } finally {
    renderer.dispose();
    kernel.dispose();
  }
}, 60_000);
