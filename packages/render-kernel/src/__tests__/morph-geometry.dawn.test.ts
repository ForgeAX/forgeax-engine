// End-to-end Dawn GPU verification for MorphGeometryKernelFeature:
// - Real GPU compute pass (`morph-geometry`, stage `before-shadow`) sharing one target-delta buffer
// - Exact pixel parity between GPU compute morph, CPU fallback (`forceCpu: true`), and baked rigid mesh
// - Deformed cast shadows and normal-lit surface updates on weight edits with zero mesh recreation
// - `trimPoolTextures()` recovery and idle retirement

import { describe, expect, it } from 'vitest';
import { mountRenderPluginsSync } from '../graph/render-plugin-host.js';
import {
  type KernelStandardFrameInput,
  KernelStandardSceneRenderer,
  kernelMat4LookAt,
  kernelMat4Multiply,
  kernelMat4Perspective,
  type MorphGeometrySourceDesc,
  packKernelMeshVertices,
} from '../index.js';
import {
  createMorphGeometryKernelFeature,
  MORPH_CHANNEL_POSITION,
} from '../pipeline/features/morph-geometry-feature.js';
import { standard3dBrowserPlugin } from '../plugins/standard-3d-browser.js';
import { createOwnedHeadlessKernel } from './owned-kernel.fixture.js';

function makeBoxGeometry(halfX: number, halfY: number, halfZ: number) {
  const faces: readonly {
    readonly n: readonly [number, number, number];
    readonly c: readonly (readonly [number, number, number])[];
  }[] = [
    {
      n: [0, 0, 1],
      c: [
        [-halfX, -halfY, halfZ],
        [halfX, -halfY, halfZ],
        [halfX, halfY, halfZ],
        [-halfX, halfY, halfZ],
      ],
    },
    {
      n: [0, 0, -1],
      c: [
        [halfX, -halfY, -halfZ],
        [-halfX, -halfY, -halfZ],
        [-halfX, halfY, -halfZ],
        [halfX, halfY, -halfZ],
      ],
    },
    {
      n: [0, 1, 0],
      c: [
        [-halfX, halfY, halfZ],
        [halfX, halfY, halfZ],
        [halfX, halfY, -halfZ],
        [-halfX, halfY, -halfZ],
      ],
    },
    {
      n: [0, -1, 0],
      c: [
        [-halfX, -halfY, -halfZ],
        [halfX, -halfY, -halfZ],
        [halfX, -halfY, halfZ],
        [-halfX, -halfY, halfZ],
      ],
    },
    {
      n: [1, 0, 0],
      c: [
        [halfX, -halfY, halfZ],
        [halfX, -halfY, -halfZ],
        [halfX, halfY, -halfZ],
        [halfX, halfY, halfZ],
      ],
    },
    {
      n: [-1, 0, 0],
      c: [
        [-halfX, -halfY, -halfZ],
        [-halfX, -halfY, halfZ],
        [-halfX, halfY, halfZ],
        [-halfX, halfY, -halfZ],
      ],
    },
  ];
  const pos: number[] = [];
  const norm: number[] = [];
  const uvs: number[] = [];
  const idx: number[] = [];
  for (let f = 0; f < faces.length; f++) {
    const face = faces[f];
    if (face === undefined) continue;
    const base = f * 4;
    for (const p of face.c) {
      pos.push(p[0], p[1], p[2]);
      norm.push(face.n[0], face.n[1], face.n[2]);
    }
    uvs.push(0, 0, 1, 0, 1, 1, 0, 1);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const vertices = packKernelMeshVertices(pos, norm, uvs);
  const vertexCount = pos.length / 3;
  const stretch = new Float32Array(pos.length);
  const lift = new Float32Array(pos.length);
  for (let i = 0; i < pos.length; i += 3) {
    if ((pos[i] as number) > 0) stretch[i] = 0.65;
    if ((pos[i + 1] as number) > 0) lift[i + 1] = 0.55;
  }
  return {
    vertices,
    indices: new Uint16Array(idx),
    vertexCount,
    stretch,
    lift,
  };
}

function bakeMorphedVertices(
  base: Float32Array,
  vertexCount: number,
  stretch: Float32Array,
  lift: Float32Array,
  w0: number,
  w1: number,
): Float32Array {
  const out = new Float32Array(base);
  for (let v = 0; v < vertexCount; v++) {
    const o = v * 12;
    const p = v * 3;
    out[o] = (base[o] as number) + w0 * (stretch[p] as number) + w1 * (lift[p] as number);
    out[o + 1] =
      (base[o + 1] as number) + w0 * (stretch[p + 1] as number) + w1 * (lift[p + 1] as number);
    out[o + 2] =
      (base[o + 2] as number) + w0 * (stretch[p + 2] as number) + w1 * (lift[p + 2] as number);
  }
  return out;
}

function translationMat4(x: number, y: number, z: number): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]);
}

function maxChannelDiff(a: Uint8Array, b: Uint8Array): { maximum: number; differing: number } {
  let maximum = 0;
  let differing = 0;
  for (let i = 0; i < a.length; i++) {
    if (i % 4 === 3) continue;
    const d = Math.abs((a[i] ?? 0) - (b[i] ?? 0));
    if (d > maximum) maximum = d;
    if (d > 2) differing += 1;
  }
  return { maximum, differing };
}

describe('GPU Morph Geometry Compute (Dawn GPU)', () => {
  it('dispatches GPU compute morph before shadow/opaque passes with exact CPU and baked parity', async () => {
    const kernel = await createOwnedHeadlessKernel();
    const renderer = KernelStandardSceneRenderer.create(kernel, {
      headless: true,
      shadowMapSize: 256,
    }).unwrap();
    mountRenderPluginsSync(renderer.slots, [standard3dBrowserPlugin()]);
    const kernelAssets = kernel.assets;
    if (kernelAssets === undefined) throw new Error('missing kernel.assets');
    const morphFeature = createMorphGeometryKernelFeature(kernelAssets, {
      supportsCompute: true,
    }).unwrap();
    renderer.registerFeature(morphFeature.feature).unwrap();

    try {
      const box = makeBoxGeometry(0.5, 0.5, 0.5);
      const backdrop = makeBoxGeometry(5, 5, 0.1);
      renderer
        .ensureMesh({ key: 'backdrop', vertices: backdrop.vertices, indices: backdrop.indices })
        .unwrap();
      renderer
        .ensureMesh({ key: 'morph-a', vertices: box.vertices, indices: box.indices })
        .unwrap();
      renderer
        .ensureMesh({ key: 'morph-b', vertices: box.vertices, indices: box.indices })
        .unwrap();
      renderer
        .ensureMesh({
          key: 'baked-a',
          vertices: bakeMorphedVertices(
            box.vertices,
            box.vertexCount,
            box.stretch,
            box.lift,
            1.0,
            0.5,
          ),
          indices: box.indices,
        })
        .unwrap();
      renderer
        .ensureMesh({
          key: 'baked-b',
          vertices: bakeMorphedVertices(
            box.vertices,
            box.vertexCount,
            box.stretch,
            box.lift,
            0.25,
            1.0,
          ),
          indices: box.indices,
        })
        .unwrap();
      renderer
        .ensureMesh({
          key: 'baked-b-updated',
          vertices: bakeMorphedVertices(
            box.vertices,
            box.vertexCount,
            box.stretch,
            box.lift,
            0.0,
            0.8,
          ),
          indices: box.indices,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-box',
          baseColor: [0.85, 0.3, 0.15, 1],
          roughness: 0.6,
          metallic: 0.0,
        })
        .unwrap();
      renderer
        .ensureMaterial({
          key: 'mat-bg',
          baseColor: [0.6, 0.6, 0.6, 1],
          roughness: 0.9,
          metallic: 0.0,
        })
        .unwrap();

      const W = 96;
      const H = 96;
      const view = new Float32Array(16);
      const proj = new Float32Array(16);
      const vp = new Float32Array(16);
      kernelMat4LookAt([0, 0, 6.5], [0, 0, 0], [0, 1, 0], view);
      kernelMat4Perspective(Math.PI / 4, W / H, 0.1, 30, proj);
      kernelMat4Multiply(proj, view, vp);

      const sourceDesc: MorphGeometrySourceDesc = {
        vertexCount: box.vertexCount,
        strideWords: 12,
        baseVertices: box.vertices,
        baseAabb: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
        channels: [{ key: 'position', bit: MORPH_CHANNEL_POSITION, offset: 0, components: 3 }],
        targets: [{ position: box.stretch }, { position: box.lift }],
      };

      const renderScene = async (
        meshA: string,
        meshB: string,
        ticketId: number,
      ): Promise<Uint8Array> => {
        const frame: KernelStandardFrameInput = {
          width: W,
          height: H,
          camera: {
            view,
            proj,
            viewProj: vp,
            position: [0, 0, 6.5],
            near: 0.1,
            far: 30,
            exposure: 1.0,
            clearColor: [0.2, 0.4, 0.6, 1],
          },
          lights: [
            {
              kind: 'directional',
              direction: [-0.4, -0.5, -1.0],
              color: [1, 1, 1],
              intensity: 2.5,
              castShadow: true,
              cascadeCount: 1,
              shadowDistance: 12,
            },
          ],
          ambient: { color: [0.15, 0.15, 0.15], intensity: 0.25 },
          objects: [
            {
              entityId: 1,
              meshKey: 'backdrop',
              materialKey: 'mat-bg',
              worldMatrix: translationMat4(0, 0, -1.2),
              castShadow: false,
              receiveShadow: true,
            },
            {
              entityId: 10,
              meshKey: meshA,
              materialKey: 'mat-box',
              worldMatrix: translationMat4(-1.2, 0, 0),
              castShadow: true,
              receiveShadow: true,
            },
            {
              entityId: 11,
              meshKey: meshB,
              materialKey: 'mat-box',
              worldMatrix: translationMat4(1.1, 0, 0),
              castShadow: true,
              receiveShadow: true,
            },
          ],
          readbackTicketId: ticketId,
        };
        renderer.renderFrame(frame).unwrap();
        return (await renderer.readbackTicket(ticketId)).unwrap().pixels;
      };

      // 1. Resolve two entities sharing ONE MorphSource on GPU compute.
      const rA = morphFeature.resolveEntity(10, 'box:1', () => sourceDesc, [1.0, 0.5], 2, false);
      const rB = morphFeature.resolveEntity(11, 'box:1', () => sourceDesc, [0.25, 1.0], 2, false);
      if (rA === undefined || rB === undefined) throw new Error('missing GPU morph result');
      renderer.setMeshExternalVertexBuffer('morph-a', rA.outputBuffer).unwrap();
      renderer.setMeshExternalVertexBuffer('morph-b', rB.outputBuffer).unwrap();
      renderer.setMeshBounds('morph-a', rA.boundsMin, rA.boundsMax);
      renderer.setMeshBounds('morph-b', rB.boundsMin, rB.boundsMax);

      const gpuPixels = await renderScene('morph-a', 'morph-b', 101);
      expect(morphFeature.stats).toMatchObject({
        sourceUploads: 1,
        outputsCreated: 2,
        weightUploads: 2,
        dispatches: 2,
        cpuDeformations: 0,
      });

      // Second frame with unchanged weights must perform ZERO additional dispatches/uploads.
      morphFeature.resolveEntity(10, 'box:1', () => sourceDesc, [1.0, 0.5], 2, false);
      morphFeature.resolveEntity(11, 'box:1', () => sourceDesc, [0.25, 1.0], 2, false);
      await renderScene('morph-a', 'morph-b', 102);
      expect(morphFeature.stats.dispatches).toBe(2);
      expect(morphFeature.stats.weightUploads).toBe(2);

      // 2. Compare against baked rigid mesh oracle (including cast shadows!).
      const bakedPixels = await renderScene('baked-a', 'baked-b', 103);
      expect(maxChannelDiff(gpuPixels, bakedPixels)).toEqual({ maximum: 0, differing: 0 });

      // 3. Compare against CPU fallback lane (`forceCpu: true`).
      const cpuA = morphFeature.resolveEntity(10, 'box:1', () => sourceDesc, [1.0, 0.5], 2, true);
      const cpuB = morphFeature.resolveEntity(11, 'box:1', () => sourceDesc, [0.25, 1.0], 2, true);
      if (cpuA === undefined || cpuB === undefined) throw new Error('missing CPU morph result');
      expect(cpuA.usedCompute).toBe(false);
      expect(cpuB.usedCompute).toBe(false);
      const cpuPixels = await renderScene('morph-a', 'morph-b', 104);
      expect(maxChannelDiff(gpuPixels, cpuPixels)).toEqual({ maximum: 0, differing: 0 });
      expect(morphFeature.stats.cpuDeformations).toBe(2);

      // 4. Dynamic weight update on entity 11 via GPU compute visibly updates geometry + shadow.
      morphFeature.resolveEntity(10, 'box:1', () => sourceDesc, [1.0, 0.5], 2, false);
      const rBUpdated = morphFeature.resolveEntity(
        11,
        'box:1',
        () => sourceDesc,
        [0.0, 0.8],
        2,
        false,
      );
      if (rBUpdated === undefined) throw new Error('missing updated GPU morph result');
      renderer.setMeshBounds('morph-b', rBUpdated.boundsMin, rBUpdated.boundsMax);
      const gpuUpdated = await renderScene('morph-a', 'morph-b', 105);
      const bakedUpdated = await renderScene('baked-a', 'baked-b-updated', 106);
      expect(maxChannelDiff(gpuPixels, gpuUpdated).differing).toBeGreaterThan(30);
      expect(maxChannelDiff(gpuUpdated, bakedUpdated)).toEqual({ maximum: 0, differing: 0 });
      expect(morphFeature.stats.sourceUploads).toBe(1);
      expect(morphFeature.stats.outputsCreated).toBe(2);

      // 5. trimPoolTextures() safety: active entities survive and re-render cleanly.
      renderer.trimPoolTextures().unwrap();
      morphFeature.trim();
      const afterTrim = await renderScene('morph-a', 'morph-b', 107);
      expect(maxChannelDiff(afterTrim, bakedUpdated)).toEqual({ maximum: 0, differing: 0 });
    } finally {
      morphFeature.dispose();
      renderer.dispose();
      kernel.dispose();
    }
  });
});
