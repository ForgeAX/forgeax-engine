import { expect, it, vi } from 'vitest';
import { addClusterLodDebugRasterPass } from '../cluster-lod/cluster-lod-graph-passes.js';
import type { KernelGraphRasterPassDesc, KernelGraphTextureHandle } from '../kernel-interfaces.js';
import { ok } from '../kernel-primitives.js';
import type { KernelStandardPipelineFrame } from '../types.js';

it('keeps the level scale of a visible asset when a deeper hierarchy enters the view', () => {
  type Pass = KernelGraphRasterPassDesc<KernelStandardPipelineFrame>;
  const depth = { format: 'depth32float' } as KernelGraphTextureHandle;
  const addRasterPass = vi.fn((_name: string, _pass: Pass) => ok(undefined));
  const graph = { createTexture: () => ok(depth), addRasterPass };
  addClusterLodDebugRasterPass(
    graph as unknown as Parameters<typeof addClusterLodDebugRasterPass>[0],
    depth,
  );
  const prepare = addRasterPass.mock.calls[0]?.[1].prepare;
  if (!prepare) throw new Error('Missing debug raster pass');
  const scales: number[] = [];
  const tables: number[] = [];
  const traversal: number[] = [];
  const resources = {
    writeUniform(bytes: Uint8Array) {
      traversal.push(new DataView(bytes.buffer, bytes.byteOffset).getUint32(28, true));
      scales.push(new DataView(bytes.buffer, bytes.byteOffset).getUint32(12, true));
      return { offset: 0, length: bytes.length };
    },
    beginBindingSet: () => ({
      bindUniformSlice: vi.fn(),
      bindSceneObjects: vi.fn(),
      bindMeshVertexBuffer: vi.fn(),
      bindBuffer(binding: number, id: number) {
        if (binding === 6) tables.push(id);
      },
      finish: () => 1,
    }),
  };
  const draw = {
    sceneRow: 0,
    vertexStrideBytes: 12,
    drawPairBuffer: 1,
    debugTriMetaBuffer: 2,
    debugMaxLodLevel: 3,
  };
  for (const draws of [
    [draw],
    [draw, { ...draw, sceneRow: 1, drawPairBuffer: 4, debugMaxLodLevel: 8 }],
    [draw],
  ]) {
    const frame = {
      clusterLodMainPlan: {
        active: true,
        debugRasterShaderId: 1,
        draws,
        dispatches: draws.map((d) => ({
          drawPairsBuffer: d.drawPairBuffer,
          emitDebugMeta: true,
          debugBufferForEmit: d.drawPairBuffer + 1,
          asset: { clustersBuffer: d.drawPairBuffer + 2 },
          hierarchyTraverse: d.sceneRow === 1 ? {} : undefined,
        })),
        maxLodLevel: Math.max(...draws.map((d) => d.debugMaxLodLevel)),
      },
    };
    prepare(
      frame as unknown as KernelStandardPipelineFrame,
      resources as unknown as Parameters<typeof prepare>[1],
    );
  }
  // Each draw has a selected and fallback binding.
  expect(tables).toEqual([3, 3, 3, 3, 6, 6, 3, 3]);
  expect(traversal).toEqual([0, 0, 0, 0, 1, 1, 0, 0]);
  expect(scales).toEqual([3, 3, 3, 3, 8, 8, 3, 3]);
});
