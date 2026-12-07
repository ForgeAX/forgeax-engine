import { expect, it } from 'vitest';
import { poolVertexStrideOf } from '../rhi-replay-helpers';

type Shader = Parameters<typeof poolVertexStrideOf>[0];
const shader = (code: string, layouts: readonly { arrayStride: number; stepMode?: string }[]) =>
  ({
    desc: { code, vertexBufferLayouts: layouts.map((layout) => ({ attributes: [], ...layout })) },
  }) as unknown as Shader;

it('addresses pooled meshes by base vertex only when slot 0 is the single per-vertex stream', () => {
  expect(poolVertexStrideOf(shader('', [{ arrayStride: 48 }]))).toBe(48);
  expect(
    poolVertexStrideOf(
      shader('', [{ arrayStride: 48 }, { arrayStride: 64, stepMode: 'instance' }]),
    ),
  ).toBe(48);
  // A base vertex would also shift slot 1, which is bound at the mesh's own byte offset.
  expect(poolVertexStrideOf(shader('', [{ arrayStride: 12 }, { arrayStride: 12 }]))).toBe(0);
  expect(poolVertexStrideOf(shader('', [{ arrayStride: 48, stepMode: 'instance' }]))).toBe(0);
  expect(poolVertexStrideOf(shader('@builtin(vertex_index) i: u32', [{ arrayStride: 48 }]))).toBe(
    0,
  );
});
