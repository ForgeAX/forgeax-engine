import { createMeshBuilder, deformationMeshSignature } from '@forgeax/engine-geometry';
import { rhi } from '@forgeax/engine-rhi-null';
import { type ClothAsset, ok } from '@forgeax/engine-types';
import { assert, expect, it } from 'vitest';
import { createClothFeature } from '../deformation/feature';
import { validateRenderFeaturePlan } from '../features/plan';

it('uses one storage or texture route across the old 512-node boundary', async () => {
  const caps = (await (await rhi.requestAdapter()).unwrap().requestDevice()).unwrap().caps;
  const mesh = createMeshBuilder({
    attributes: {
      position: Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0),
      normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1),
      uv: Float32Array.of(0, 0, 1, 0, 0, 1),
      tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
    },
    indices: Uint16Array.of(0, 1, 2),
  })
    .build()
    .unwrap();
  const feature = createClothFeature();
  function plan(count: number, compute: boolean) {
    const rest = [0, 0, 0],
      triangles: number[] = [];
    for (let i = 1; i < count; i++) {
      const angle = ((i - 1) * 2 * Math.PI) / (count - 1);
      rest.push(Math.cos(angle), Math.sin(angle), 0);
      triangles.push(0, i, 1 + (i % (count - 1)));
    }
    const cloth: ClothAsset = {
      kind: 'cloth',
      version: 1,
      meshSignature: deformationMeshSignature(mesh),
      meshGuid: '019fb265-1819-7000-8000-00000000c107',
      rest,
      triangles,
      bindings: Array.from({ length: 3 }, () => [0, 0, 0, 0, 0, 0, 1, 1, 0, 0]).flat(),
    };
    return feature.plan(
      [
        {
          name: 'surface',
          binding: 1,
          mesh: 2,
          bindingRevision: count,
          meshRevision: 1,
          positions: new Float32Array(),
        },
      ],
      {
        caps: { ...caps, compute, storageBuffer: compute },
        generation: 1,
        views: [],
        frame: { frameNumber: 1 },
        resolveAsset: (id) => ok(id === 1 ? cloth : mesh),
      },
    );
  }
  for (const compute of [true, false])
    for (const count of [153, 512, 513]) {
      const work = plan(count, compute).unwrap().work[0];
      assert.isDefined(work);
      expect(validateRenderFeaturePlan(feature.identity, work).ok).toBe(true);
      const pass = work.passes[0];
      if (compute) {
        expect(pass?.kind).toBe('compute');
        expect(work.resources).toContainEqual(
          expect.objectContaining({
            kind: 'buffer',
            name: 'surface-nodes',
            size: count * 24,
            usage: ['storage'],
          }),
        );
      } else {
        assert(pass?.kind === 'deformation-texture');
        expect(pass.pose?.byteLength).toBe(count * 32);
        expect(pass.height).toBe(Math.ceil((count * 2) / 1024));
      }
    }
});
