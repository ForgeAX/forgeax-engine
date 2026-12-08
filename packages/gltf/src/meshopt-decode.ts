import type { BufferViewJson } from './accessor/decode-accessor.js';
import {
  GLTF_MESHOPT_FILTERS,
  GLTF_MESHOPT_MODES,
  type GltfError,
  type GltfMeshoptFilter,
  type GltfMeshoptMode,
  gltfFailure,
  ok,
  type Result,
} from './errors.js';

export interface MeshoptCompressionJson {
  readonly buffer: number;
  readonly byteOffset?: number;
  readonly byteLength: number;
  readonly byteStride: number;
  readonly count: number;
  readonly mode: GltfMeshoptMode;
  readonly filter?: GltfMeshoptFilter;
}

export interface MeshoptBufferViewJson extends BufferViewJson {
  readonly extensions?: {
    readonly EXT_meshopt_compression?: MeshoptCompressionJson;
  };
}

export interface GltfBufferViewDecodeCapability {
  readonly decode: (input: {
    readonly source: Uint8Array;
    readonly count: number;
    readonly stride: number;
    readonly mode: GltfMeshoptMode;
    readonly filter: GltfMeshoptFilter;
  }) => Uint8Array | Promise<Uint8Array>;
}

interface MeshoptProjection {
  readonly bufferViews: readonly MeshoptBufferViewJson[];
  readonly buffers: readonly Uint8Array[];
  readonly decodedCount: number;
}

function viewBytes(
  view: MeshoptBufferViewJson,
  buffers: readonly Uint8Array[],
): Uint8Array | undefined {
  const buffer = buffers[view.buffer];
  const offset = view.byteOffset ?? 0;
  return buffer === undefined ||
    view.byteLength <= 0 ||
    offset < 0 ||
    offset + view.byteLength > buffer.length
    ? undefined
    : buffer.subarray(offset, offset + view.byteLength);
}

const isPositiveInt = (n: number) => Number.isInteger(n) && n > 0;
function validMode(mode: string): mode is GltfMeshoptMode {
  return GLTF_MESHOPT_MODES.some((candidate) => candidate === mode);
}

function validFilter(filter: string): filter is GltfMeshoptFilter {
  return GLTF_MESHOPT_FILTERS.some((candidate) => candidate === filter);
}

/**
 * Resolve EXT_meshopt_compression bufferViews before any accessor consumer.
 * Optional assets keep a valid core bufferView fallback when no decoder is
 * installed; required or compressed-only assets fail with a structured error.
 */
export async function projectMeshoptBufferViews(
  inputViews: readonly MeshoptBufferViewJson[],
  inputBuffers: readonly Uint8Array[],
  extensionsRequired: readonly string[],
  capability?: GltfBufferViewDecodeCapability,
): Promise<Result<MeshoptProjection, GltfError>> {
  const buffers = [...inputBuffers];
  const bufferViews = inputViews.map((view) => ({ ...view }));
  const required = extensionsRequired.includes('EXT_meshopt_compression');
  let decodedCount = 0;

  for (let index = 0; index < bufferViews.length; index++) {
    const view = bufferViews[index];
    const extension = view?.extensions?.EXT_meshopt_compression;
    if (view === undefined || extension === undefined) continue;

    const filter = extension.filter ?? 'NONE';
    const safeMode: GltfMeshoptMode = validMode(extension.mode) ? extension.mode : 'ATTRIBUTES';
    const safeFilter: GltfMeshoptFilter = validFilter(filter) ? filter : 'NONE';
    const decodeFail = (actual: string) =>
      gltfFailure('gltf-meshopt-decode-failed', {
        bufferView: index,
        actual,
        mode: safeMode,
        filter: safeFilter,
      });

    if (
      !validMode(extension.mode) ||
      !validFilter(filter) ||
      (extension.mode !== 'ATTRIBUTES' && filter !== 'NONE') ||
      !isPositiveInt(extension.byteStride) ||
      !isPositiveInt(extension.count) ||
      !isPositiveInt(extension.byteLength)
    ) {
      return decodeFail('invalid mode/filter/stride/count/byteLength');
    }

    const fallback = viewBytes(view, buffers);
    if (capability === undefined) {
      if (!required && fallback !== undefined) continue;
      return gltfFailure('gltf-meshopt-decoder-required', {
        bufferView: index,
        actual: required ? 'required' : 'compressed-only',
        hasCoreFallback: fallback !== undefined,
      });
    }

    const compressedBuffer = buffers[extension.buffer];
    const compressedOffset = extension.byteOffset ?? 0;
    if (
      compressedBuffer === undefined ||
      !Number.isInteger(compressedOffset) ||
      compressedOffset < 0 ||
      compressedOffset + extension.byteLength > compressedBuffer.length
    ) {
      return decodeFail('compressed range out of bounds');
    }

    let decoded: Uint8Array;
    try {
      decoded = await capability.decode({
        source: compressedBuffer.subarray(
          compressedOffset,
          compressedOffset + extension.byteLength,
        ),
        count: extension.count,
        stride: extension.byteStride,
        mode: extension.mode,
        filter,
      });
    } catch (cause) {
      return decodeFail(
        `decoder rejected compressed range: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }

    const expectedLength = extension.count * extension.byteStride;
    if (!(decoded instanceof Uint8Array) || decoded.byteLength !== expectedLength) {
      return decodeFail(
        `decoded byteLength=${decoded?.byteLength ?? 'invalid'}, expected=${expectedLength}`,
      );
    }

    const { extensions: _extensions, ...plainView } = view;
    bufferViews[index] = {
      ...plainView,
      buffer: buffers.length,
      byteOffset: 0,
      byteLength: expectedLength,
    };
    buffers.push(decoded);
    decodedCount++;
  }

  return ok({ bufferViews, buffers, decodedCount });
}
