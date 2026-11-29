import { RhiError } from '@forgeax/engine-rhi';
import type { ValidatedRenderable } from './frame-snapshot';
import type { RenderSystemInternals } from './render-context';

/** Resolve the same physical stream for surface, depth and caster draws. */
export function geometryVertexBuffer(
  runtime: Pick<RenderSystemInternals, 'viewOwner' | 'errorRegistry'>,
  entry: ValidatedRenderable,
) {
  const gpuVertex = entry.source.gpuVertexSource;
  let vertexBuffer = entry.mesh.vertexBuffer.handle;
  if (gpuVertex) {
    const output = runtime.viewOwner?.preparedResolver.gpuWork.resolveNamedBuffer(
      gpuVertex.feature,
      gpuVertex.resource,
    );
    if (!output || output.size < entry.mesh.vboBytes || (output.physicalUsage & 32) === 0) {
      runtime.errorRegistry.fire(
        new RhiError({
          code: 'rhi-not-available',
          expected: 'current feature vertex output matches the actual MeshAsset layout and extent',
          hint: 'prepare the declared storage/vertex buffer through the native RenderFeature before rendering this mesh',
        }),
      );
      return undefined;
    }
    vertexBuffer = output.buffer;
  }
  return vertexBuffer;
}
