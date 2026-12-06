// File-entry wrappers (Node-only, dynamic-import isolated).

import { gltfFailure, malformedHeader, type Result } from './errors.js';
import { type ExternalLoader, type GltfDoc, type GltfParseError, parseGltf } from './parse-gltf.js';

const toArrayBuffer = (buf: Buffer) =>
  buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;

/** Parse a `.gltf` file from disk after verifying its sibling `<source>.meta.json`. */
export async function parseGltfFromFile(
  filePath: string,
): Promise<Result<GltfDoc, GltfParseError>> {
  const fs = await import('node:fs/promises');
  const expectedMetaPath = `${filePath}.meta.json`;
  try {
    await fs.stat(expectedMetaPath);
  } catch {
    return gltfFailure('gltf-meta-missing', { filePath, expectedMetaPath });
  }
  const bytes = await fs.readFile(filePath);
  let json: unknown;
  try {
    json = JSON.parse(bytes.toString('utf-8'));
  } catch {
    return malformedHeader(filePath, 0);
  }
  const path = await import('node:path');
  const baseDir = path.dirname(filePath);
  const externalLoader: ExternalLoader = async (uri) =>
    toArrayBuffer(await fs.readFile(path.resolve(baseDir, uri)));
  return parseGltf(json, externalLoader, filePath);
}
