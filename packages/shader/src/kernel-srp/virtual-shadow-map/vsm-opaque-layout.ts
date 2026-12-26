import type { CachedMeshRecord } from '../standard-renderer-resources.js';
import type { VsmRasterMeshLayoutSpec } from './vsm-controller.js';

function isPositionAttribute(attribute: GPUVertexAttribute): boolean {
  return attribute.shaderLocation === 0;
}

export function resolveOpaqueRasterLayout(
  mesh: CachedMeshRecord,
  prior?: VsmRasterMeshLayoutSpec,
): VsmRasterMeshLayoutSpec {
  const split = mesh.hasSplitStreams === true;
  const stream = split ? mesh.vertexStreams?.[0] : undefined;
  const stride = split ? (stream?.arrayStride ?? 12) : Math.max(12, mesh.vertexStrideBytes ?? 48);
  const position = stream?.attributes.find(isPositionAttribute);
  const offset = position === undefined ? 0 : position.offset;
  const format = position === undefined ? 'float32x3' : position.format;

  // Re-read the borrowed stream. A mesh identifier can outlive a layout change.
  if (prior && !prior.masked && !prior.skinned && !prior.customAdapter) {
    const layout = prior.layouts[0];
    const attr: GPUVertexAttribute | undefined = Array.isArray(layout?.attributes)
      ? layout.attributes[0]
      : undefined;
    if (
      attr &&
      Object.is(layout?.arrayStride, stride) &&
      Object.is(attr.offset, offset) &&
      attr.format === format
    ) {
      return prior;
    }
  }
  return {
    key: `op:${stride}:${offset}:${format}`,
    masked: false,
    skinned: false,
    vertexLayoutId: 0,
    maxVertexStreamCount: 1,
    layouts: [
      {
        arrayStride: stride,
        stepMode: 'vertex',
        attributes: [{ shaderLocation: 0, offset, format }],
      },
    ],
  };
}
