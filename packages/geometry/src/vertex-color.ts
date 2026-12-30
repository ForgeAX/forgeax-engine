import {
  ASSET_ERROR_HINTS,
  AssetError,
  err,
  type MeshAsset,
  ok,
  type Result,
  srgbChannelToLinear,
  type VertexAttributeMap,
} from '@forgeax/engine-types';
import {
  interleavedMesh,
  meshAttributeChannels,
  meshAttributeLayout,
  meshAttributeWindow,
} from './mesh-storage';
import {
  deriveVertexCount,
  deriveVertexLayoutProjection,
  packInterleavedVertexAttributes,
  packVertexAttributes,
} from './vertex-attribute-layout';

function packMeshWithColor(
  mesh: MeshAsset,
  attributes: VertexAttributeMap,
  vertexCount: number,
): Result<MeshAsset, AssetError> {
  if (mesh.attributeStorage === 'static-streams') {
    const packed = packVertexAttributes(attributes, vertexCount, 'static-streams');
    if (!packed.ok) return packed;
    const nextStorage: 'interleaved' | 'static-streams' =
      packed.value.projection.streams !== undefined ? 'static-streams' : 'interleaved';
    return ok({
      ...mesh,
      attributeStorage: nextStorage,
      vertices: packed.value.vertices,
      attributes: meshAttributeLayout(packed.value.projection),
    });
  }
  const packed = packInterleavedVertexAttributes(attributes, vertexCount);
  if (!packed.ok) return packed;
  const result = {
    ...mesh,
    attributeStorage: undefined,
    vertices: packed.value.vertices,
    attributes,
  };
  return ok(mesh.attributeStorage === 'interleaved' ? interleavedMesh(result) : result);
}

/**
 * Return a copy of `mesh` whose every vertex carries one constant linear RGBA
 * `color`. The packed buffer is repacked from the canonical attribute map,
 * preserving `'interleaved'` and `'static-streams'` storage modes so layout,
 * bounds and submeshes stay derived from the same source.
 */
export function withVertexColor(
  mesh: MeshAsset,
  rgbaLinear: readonly [number, number, number, number],
): Result<MeshAsset, AssetError> {
  // An inconsistent source buffer surfaces as the packer's vertex-count error.
  const vertexCount =
    deriveVertexCount(mesh.vertices, deriveVertexLayoutProjection(mesh.attributes)) ?? -1;
  const color = new Float32Array(Math.max(0, vertexCount) * 4);
  for (let vertex = 0; vertex < vertexCount; vertex++) color.set(rgbaLinear, vertex * 4);
  const attributes: VertexAttributeMap = { ...meshAttributeChannels(mesh), color };
  return packMeshWithColor(mesh, attributes, vertexCount);
}

export interface WithVertexColorsOptions {
  /** Colour space of the input. `'linear'` (default) matches Three's working space; `'srgb'` decodes RGB (alpha stays linear). */
  readonly space?: 'linear' | 'srgb';
}

function colorsError(expected: string, vertexCount: number, actualLength: number): AssetError {
  return new AssetError({
    code: 'asset-invalid-value',
    expected,
    hint: `${ASSET_ERROR_HINTS['asset-invalid-value']}; pass one RGB (3) or RGBA (4) float triple per vertex, in vertex order`,
    detail: {
      field: 'color',
      reason: 'attribute-cardinality-mismatch',
      vertexCount,
      componentsPerVertex: 3,
      expectedLength: vertexCount * 3,
      actualLength,
    },
  });
}

/**
 * Return a copy of `mesh` with per-vertex colours, the equivalent of Three's
 * `geometry.setAttribute('color', ...)` + `vertexColors`. `colors` holds RGB
 * (3 floats) or RGBA (4 floats) per vertex; RGB gets alpha 1. Preserves
 * `'interleaved'` and `'static-streams'` storage modes without requiring a
 * separate repack call. Values are linear by default; pass `{ space: 'srgb' }`
 * for hex-like sRGB values (alpha is never decoded).
 */
export function withVertexColors(
  mesh: MeshAsset,
  colors: ArrayLike<number>,
  options: WithVertexColorsOptions = {},
): Result<MeshAsset, AssetError> {
  const positionWindow = meshAttributeWindow(mesh, 'position');
  const vertexCount =
    positionWindow !== undefined && positionWindow.data instanceof Float32Array
      ? positionWindow.count
      : 0;
  const width = colors.length === vertexCount * 4 ? 4 : 3;
  if (!Number.isInteger(vertexCount) || colors.length !== vertexCount * width) {
    return err(
      colorsError(
        `${vertexCount * 3} (RGB) or ${vertexCount * 4} (RGBA) colour floats for ${vertexCount} vertices, got ${colors.length}`,
        vertexCount,
        colors.length,
      ),
    );
  }
  const decode = options.space === 'srgb' ? srgbChannelToLinear : (value: number) => value;
  const color = new Float32Array(vertexCount * 4);
  for (let vertex = 0; vertex < vertexCount; vertex++) {
    for (let channel = 0; channel < 3; channel++) {
      color[vertex * 4 + channel] = decode(colors[vertex * width + channel] as number);
    }
    color[vertex * 4 + 3] = width === 4 ? (colors[vertex * 4 + 3] as number) : 1;
  }
  const attributes: VertexAttributeMap = { ...meshAttributeChannels(mesh), color };
  return packMeshWithColor(mesh, attributes, vertexCount);
}
