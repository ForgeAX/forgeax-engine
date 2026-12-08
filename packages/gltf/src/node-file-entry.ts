// File-entry wrappers (Node-only, dynamic-import isolated).

import { gltfFailure, malformedHeader, ok, type Result } from './errors.js';
import {
  type ExternalLoader,
  type GltfDoc,
  type GltfParseError,
  parseGlb,
  parseGltf,
} from './parse-gltf.js';

const toArrayBuffer = (buf: Buffer) =>
  buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;

async function readSourceWithMetaCheck(
  filePath: string,
): Promise<
  Result<{ readonly bytes: Buffer; readonly fs: typeof import('node:fs/promises') }, GltfParseError>
> {
  const fs = await import('node:fs/promises');
  const expectedMetaPath = `${filePath}.meta.json`;
  try {
    await fs.stat(expectedMetaPath);
  } catch {
    return gltfFailure('gltf-meta-missing', { filePath, expectedMetaPath });
  }
  return ok({ bytes: await fs.readFile(filePath), fs });
}

/** Parse a `.gltf` file from disk after verifying its sibling `<source>.meta.json`. */
export async function parseGltfFromFile(
  filePath: string,
): Promise<Result<GltfDoc, GltfParseError>> {
  const loaded = await readSourceWithMetaCheck(filePath);
  if (!loaded.ok) return loaded;
  let json: unknown;
  try {
    json = JSON.parse(loaded.value.bytes.toString('utf-8'));
  } catch {
    return malformedHeader(filePath, 0);
  }
  const path = await import('node:path');
  const baseDir = path.dirname(filePath);
  const externalLoader: ExternalLoader = async (uri) =>
    toArrayBuffer(await loaded.value.fs.readFile(path.resolve(baseDir, uri)));
  return parseGltf(json, externalLoader, filePath);
}

/** Parse a `.glb` file from disk after verifying its sibling `<source>.meta.json`. */
export async function parseGlbFromFile(filePath: string): Promise<Result<GltfDoc, GltfParseError>> {
  const loaded = await readSourceWithMetaCheck(filePath);
  if (!loaded.ok) return loaded;
  return parseGlb(toArrayBuffer(loaded.value.bytes), filePath);
}
