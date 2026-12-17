import {
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  packKernelMeshVertices,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { createOwnedHeadlessKernel } from '../kernel/__tests__/owned-kernel.fixture';

function makePlane(halfSize: number) {
  const positions = new Float32Array([
    -halfSize,
    0,
    halfSize,
    halfSize,
    0,
    halfSize,
    halfSize,
    0,
    -halfSize,
    -halfSize,
    0,
    -halfSize,
  ]);
  const normals = new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]);
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
  return { vertices: packKernelMeshVertices(positions, normals, uvs), indices };
}

function makeBox(half: number) {
  const s = half;
  const p = [
    [-s, -s, s],
    [s, -s, s],
    [s, s, s],
    [-s, s, s],
    [-s, -s, -s],
    [-s, s, -s],
    [s, s, -s],
    [s, -s, -s],
    [-s, s, -s],
    [-s, s, s],
    [s, s, s],
    [s, s, -s],
    [-s, -s, -s],
    [s, -s, -s],
    [s, -s, s],
    [-s, -s, s],
    [s, -s, -s],
    [s, s, -s],
    [s, s, s],
    [s, -s, s],
    [-s, -s, -s],
    [-s, -s, s],
    [-s, s, s],
    [-s, s, -s],
  ];
  const n = [
    [0, 0, 1],
    [0, 0, -1],
    [0, 1, 0],
    [0, -1, 0],
    [1, 0, 0],
    [-1, 0, 0],
  ];
  const positions = new Float32Array(24 * 3);
  const normals = new Float32Array(24 * 3);
  const uvs = new Float32Array(24 * 2);
  const indices = new Uint16Array(36);
  for (let f = 0; f < 6; f++) {
    const nm = n[f] ?? [0, 0, 1];
    for (let v = 0; v < 4; v++) {
      const idx = f * 4 + v;
      const pt = p[idx] ?? [0, 0, 0];
      positions[idx * 3] = pt[0] ?? 0;
      positions[idx * 3 + 1] = pt[1] ?? 0;
      positions[idx * 3 + 2] = pt[2] ?? 0;
      normals[idx * 3] = nm[0] ?? 0;
      normals[idx * 3 + 1] = nm[1] ?? 0;
      normals[idx * 3 + 2] = nm[2] ?? 0;
      uvs[idx * 2] = v === 1 || v === 2 ? 1 : 0;
      uvs[idx * 2 + 1] = v >= 2 ? 1 : 0;
    }
    const i0 = f * 4;
    indices.set([i0, i0 + 1, i0 + 2, i0, i0 + 2, i0 + 3], f * 6);
  }
  return { vertices: packKernelMeshVertices(positions, normals, uvs), indices };
}

describe('Deferred HDRP GTAO graph on Dawn GPU', () => {
  it('darkens occluded corner creases via GBuffer normal + HZB + TemporalHistoryPool and disposes cleanly', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      outputFormat: 'rgba8unorm',
    }).unwrap();

    try {
      const plane = makePlane(6);
      const box = makeBox(1);
      renderer.ensureMesh({ key: 'plane', ...plane }).unwrap();
      renderer.ensureMesh({ key: 'box', ...box }).unwrap();
      renderer
        .ensureMaterial({ key: 'white', baseColor: [0.85, 0.85, 0.85, 1], roughness: 0.9 })
        .unwrap();

      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const viewProj = new Float32Array(16);
      kernelMat4LookAt([0, 3.0, 5.0], [0, 0.5, 0], [0, 1, 0], view);
      kernelMat4Perspective((50 * Math.PI) / 180, 1, 0.1, 100, proj);
      kernelMat4Multiply(proj, view, viewProj);

      const objects = [
        {
          entityId: 1,
          meshKey: 'plane',
          materialKey: 'white',
          worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        },
        {
          entityId: 2,
          meshKey: 'box',
          materialKey: 'white',
          worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 1]),
        },
      ];

      const renderMode = async (ao: boolean, ticket: number) => {
        for (let f = 0; f < 3; f++) {
          renderer
            .renderFrame({
              width: 64,
              height: 64,
              deferredPath: true,
              deferredAo: ao
                ? {
                    enabled: true,
                    method: 'gtao',
                    intensity: 1.0,
                    radius: 2.0,
                    spatialFilter: true,
                    temporalFilter: true,
                  }
                : undefined,
              camera: {
                view,
                proj,
                viewProj,
                near: 0.1,
                far: 100,
                position: [0, 3.0, 5.0],
                clearColor: [0, 0, 0, 1],
                tonemap: 'none',
                exposure: 1,
              },
              lights: [],
              skylight: {
                skyColor: [0.6, 0.6, 0.6],
                groundColor: [0.6, 0.6, 0.6],
                intensity: 1.0,
              },
              objects,
              readbackTicketId: f === 2 ? ticket : undefined,
            })
            .unwrap();
        }
        return (await renderer.readbackTicket(ticket)).unwrap();
      };

      const noAo = await renderMode(false, 7101);
      const withGtao = await renderMode(true, 7102);

      let sumNoAo = 0;
      let sumWithGtao = 0;
      for (let i = 0; i < noAo.pixels.length; i += 4) {
        sumNoAo += noAo.pixels[i] ?? 0;
        sumWithGtao += withGtao.pixels[i] ?? 0;
      }
      expect(sumNoAo).toBeGreaterThan(0);
      expect(sumWithGtao).toBeLessThan(sumNoAo);
    } finally {
      renderer.dispose();
      kernel.dispose();
    }
  });
});
