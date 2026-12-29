import type { TextureMipPolicy, TextureShape } from '@forgeax/engine-types';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function parseTextureShape(value: unknown): TextureShape | undefined {
  if (!isRecord(value) || !isRecord(value.extent)) return undefined;
  const { width, height, layers, depth } = value.extent;
  if (!positiveInteger(width) || !positiveInteger(height)) return undefined;
  if (value.viewDimension === '2d' && layers === undefined && depth === undefined) {
    return { viewDimension: '2d', extent: { width, height } };
  }
  if (value.viewDimension === '2d-array' && positiveInteger(layers) && depth === undefined) {
    return { viewDimension: '2d-array', extent: { width, height, layers } };
  }
  if (value.viewDimension === 'cube' && layers === 6 && width === height && depth === undefined) {
    return { viewDimension: 'cube', extent: { width, height, layers: 6 } };
  }
  if (value.viewDimension === '3d' && positiveInteger(depth) && layers === undefined) {
    return { viewDimension: '3d', extent: { width, height, depth } };
  }
  return undefined;
}

export function parseTextureMipPolicy(value: unknown): TextureMipPolicy | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind === 'none') return { kind: 'none' };
  if (value.kind === 'generate') {
    if (value.alphaCoverageThreshold === undefined) return { kind: 'generate' };
    if (typeof value.alphaCoverageThreshold === 'number') {
      return { kind: 'generate', alphaCoverageThreshold: value.alphaCoverageThreshold };
    }
    return undefined;
  }
  if (value.kind === 'packed' && positiveInteger(value.levelCount)) {
    return { kind: 'packed', levelCount: value.levelCount };
  }
  return undefined;
}
