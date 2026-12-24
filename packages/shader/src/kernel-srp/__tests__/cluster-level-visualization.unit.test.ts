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
  const resources = {
    writeUniform(bytes: Uint8Array) {
      scales.push(new DataView(bytes.buffer, bytes.byteOffset).getUint32(12, true));
      return { offset: 0, length: bytes.length };
    },
    beginBindingSet: () => ({
      bindUniformSlice: vi.fn(),
      bindSceneObjects: vi.fn(),
      bindMeshVertexBuffer: vi.fn(),
      bindBuffer: vi.fn(),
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
  for (const draws of [[draw], [draw, { ...draw, sceneRow: 1, debugMaxLodLevel: 8 }], [draw]]) {
    const frame = {
      clusterLodMainPlan: {
        active: true,
        debugRasterShaderId: 1,
        draws,
        maxLodLevel: Math.max(...draws.map((d) => d.debugMaxLodLevel)),
      },
    };
    prepare(
      frame as unknown as KernelStandardPipelineFrame,
      resources as unknown as Parameters<typeof prepare>[1],
    );
  }
  // Each draw has a selected and fallback binding.
  expect(scales).toEqual([3, 3, 3, 3, 8, 8, 3, 3]);
});
