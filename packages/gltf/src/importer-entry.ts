import { createGltfImporter } from './gltf-importer.js';
import type { GltfBufferViewDecodeCapability } from './meshopt-decode.js';

type MeshoptModule = typeof import('meshoptimizer');

let meshoptReady: Promise<MeshoptModule['MeshoptDecoder']> | undefined;

function loadMeshoptDecoder(): Promise<MeshoptModule['MeshoptDecoder']> {
  meshoptReady ??= import('meshoptimizer')
    .then(async ({ MeshoptDecoder }) => {
      await MeshoptDecoder.ready;
      return MeshoptDecoder;
    })
    .catch((cause: unknown) => {
      meshoptReady = undefined;
      throw cause;
    });
  return meshoptReady;
}

/**
 * Lazy browser/build consumer capability for EXT_meshopt_compression.
 * Meshopt WASM initializes only when an asset actually uses the extension,
 * and failed startup clears the cached promise for clean retry.
 */
export const meshoptDecoder: GltfBufferViewDecodeCapability = {
  async decode({ source, count, stride, mode, filter }) {
    const decoder = await loadMeshoptDecoder();
    const target = new Uint8Array(count * stride);
    decoder.decodeGltfBuffer(target, count, stride, source, mode, filter);
    return target;
  },
};

/**
 * Build-only glTF importer entry. The player-facing package remains free of
 * the Meshopt WASM dependency; hosts opt into this entry when importing files.
 */
export const gltfImporter = createGltfImporter({
  meshopt: meshoptDecoder,
});

export { createGltfImporter } from './gltf-importer.js';
