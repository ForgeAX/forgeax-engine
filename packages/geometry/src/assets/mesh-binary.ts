import type {
  AssetGuid,
  MeshAsset,
  MeshCardLayout,
  MeshMaterialSlot,
  MorphTarget,
  Submesh,
  VertexAttributeMap,
} from '@forgeax/engine-types';
import { parseAssetGuid } from '@forgeax/engine-types/internal/asset-guid-codec';
import { PROCEDURAL_FLOATS_PER_VERTEX } from '../box';
import { admitsMeshCardLayout, validateMeshCardLayout } from '../mesh-card-artifact';
import { validateMeshCollisionAttachment } from '../mesh-collision';
import { isValidLodHysteresis, prepareMeshData } from '../mesh-data';
import { deriveVertexLayoutProjection } from '../vertex-attribute-layout';

import { binLodScreenSize, type UnpackedMeshBin, unpackMeshBinForAsset } from './unpack-mesh-bin';

type PackedMaterialSlots = readonly (UnpackedMeshBin['materialSlots'][number] & {
  /** Direct Pack JSON keeps the authoring GUID until the producer boundary. */
  readonly defaultMaterial?: string;
})[];

function parseGuid(value: unknown): AssetGuid | undefined {
  if (value instanceof Uint8Array && value.byteLength === 16) return value as AssetGuid;
  if (typeof value !== 'string') return undefined;
  const parsed = parseAssetGuid(value);
  return parsed.ok ? parsed.value : undefined;
}

function floatArray(value: unknown): Float32Array | undefined {
  if (value instanceof Float32Array) return value;
  if (Array.isArray(value)) return new Float32Array(value as number[]);
  return undefined;
}

function indexArray(value: unknown): Uint16Array | Uint32Array | undefined {
  if (value instanceof Uint16Array || value instanceof Uint32Array) {
    return value.length === 0 ? undefined : value;
  }
  if (!Array.isArray(value)) return undefined;
  if (value.length === 0) return undefined;
  return value.some((entry) => entry > 0xffff)
    ? new Uint32Array(value as number[])
    : new Uint16Array(value as number[]);
}

function integerArray(value: unknown): Uint16Array | undefined {
  if (value instanceof Uint16Array) return value;
  if (Array.isArray(value)) return new Uint16Array(value as number[]);
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function morphTargets(value: unknown): readonly MorphTarget[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) return undefined;
  const targets: MorphTarget[] = [];
  for (const raw of value) {
    if (raw === null || typeof raw !== 'object') return undefined;
    const target: { position?: Float32Array; normal?: Float32Array; tangent?: Float32Array } = {};
    for (const [key, stream] of Object.entries(raw as Record<string, unknown>)) {
      if (key !== 'position' && key !== 'normal' && key !== 'tangent') return undefined;
      const typed = floatArray(stream);
      if (typed === undefined) return undefined;
      target[key] = typed;
    }
    if (Object.keys(target).length === 0) return undefined;
    targets.push(target);
  }
  return targets;
}

function materialSlotsFor(
  raw: PackedMaterialSlots | undefined,
  submeshes: readonly Submesh[],
  refs: readonly string[],
): readonly MeshMaterialSlot[] | undefined {
  if (raw === undefined)
    return submeshes.map((_submesh, index) => ({ slotName: `LegacySlot_${index}` }));
  const result: MeshMaterialSlot[] = [];
  for (const [index, slot] of raw.entries()) {
    if (slot === null || typeof slot !== 'object') return undefined;
    const reference =
      slot.defaultMaterialRef === undefined ? slot.defaultMaterial : refs[slot.defaultMaterialRef];
    const defaultMaterial = reference === undefined ? undefined : parseGuid(reference);
    if (
      (slot.defaultMaterialRef !== undefined || slot.defaultMaterial !== undefined) &&
      defaultMaterial === undefined
    )
      return undefined;
    result.push({
      slotName:
        typeof slot.slotName === 'string' && slot.slotName.trim().length > 0
          ? slot.slotName
          : `LegacySlot_${index}`,
      ...(typeof slot.sourceKey === 'string' ? { sourceKey: slot.sourceKey } : {}),
      ...(defaultMaterial === undefined ? {} : { defaultMaterial }),
    });
  }
  return result;
}

function meshLods(raw: unknown, refs: readonly string[]): MeshAsset['lods'] | false {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 7) return false;
  let previousSize = Number.POSITIVE_INFINITY;
  const lods: NonNullable<MeshAsset['lods']>[number][] = [];
  for (const row of raw) {
    if (row === null || typeof row !== 'object') return false;
    const reference = row.mesh ?? row.meshRef;
    const mesh = parseGuid(typeof reference === 'number' ? refs[reference] : reference);
    const screenSize = binLodScreenSize(row);
    if (
      mesh === undefined ||
      typeof screenSize !== 'number' ||
      !Number.isFinite(screenSize) ||
      screenSize <= 0 ||
      screenSize >= previousSize
    )
      return false;
    lods.push({ mesh, screenSize });
    previousSize = screenSize;
  }
  return lods;
}

function submeshesFor(
  raw: readonly Record<string, unknown>[] | undefined,
  vertexCount: number,
  indexCount: number,
): readonly Submesh[] {
  const values =
    raw === undefined || raw.length === 0
      ? [{ indexOffset: 0, indexCount, vertexCount, topology: 'triangle-list' }]
      : raw;
  return values.map((value, index) => ({
    indexOffset: typeof value.indexOffset === 'number' ? value.indexOffset : 0,
    indexCount: typeof value.indexCount === 'number' ? value.indexCount : indexCount,
    vertexCount: typeof value.vertexCount === 'number' ? value.vertexCount : vertexCount,
    topology:
      value.topology === 'line-list' ||
      value.topology === 'line-strip' ||
      value.topology === 'point-list' ||
      value.topology === 'triangle-strip'
        ? value.topology
        : 'triangle-list',
    materialSlot: typeof value.materialSlot === 'number' ? value.materialSlot : index,
  }));
}

function deriveAabb(vertices: Float32Array, stride: number): Float32Array | undefined {
  if (vertices.length === 0) return new Float32Array(6);
  if (stride < 3 || vertices.length < 3 || vertices.length % stride !== 0) return undefined;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let offset = 0; offset < vertices.length; offset += stride) {
    const x = vertices[offset];
    const y = vertices[offset + 1];
    const z = vertices[offset + 2];
    if (x === undefined || y === undefined || z === undefined) return undefined;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    maxZ = Math.max(maxZ, z);
  }
  return Float32Array.of(minX, minY, minZ, maxX, maxY, maxZ);
}

interface MeshParts {
  readonly attributeStorage?: 'interleaved' | 'static-streams';
  readonly vertices: unknown;
  readonly indices?: unknown;
  readonly attributes?: unknown;
  readonly aabb?: unknown;
  readonly submeshes?: readonly Record<string, unknown>[];
  readonly cardLayout?: MeshCardLayout;
  readonly collision?: unknown;
  readonly materialSlots?: PackedMaterialSlots;
  readonly morphTargets?: unknown;
  readonly morphWeights?: unknown;
  readonly floatsPerVertex?: number;
  readonly uvSetCount?: number;
  readonly lods?: unknown;
  readonly lodHysteresis?: unknown;
}

const FLOAT_ATTRIBUTE_KEYS = [
  'position',
  'normal',
  'uv',
  'tangent',
  'uv1',
  'uv2',
  'uv3',
  'uv4',
  'uv5',
  'uv6',
  'uv7',
  'color',
] as const;

const EXTRA_UV_KEYS = ['uv1', 'uv2', 'uv3', 'uv4', 'uv5', 'uv6', 'uv7'] as const;

function isEmptyIndexSource(value: unknown): boolean {
  return (
    (Array.isArray(value) && value.length === 0) ||
    (ArrayBuffer.isView(value) && value.byteLength === 0)
  );
}

function vertexAttributesFor(raw: unknown): VertexAttributeMap | undefined {
  const source = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const attributes: VertexAttributeMap = {};
  for (const key of FLOAT_ATTRIBUTE_KEYS) {
    const value = floatArray(source[key]);
    if (source[key] !== undefined && value === undefined) return undefined;
    if (value !== undefined) attributes[key] = value;
  }
  const skinIndex = integerArray(source.skinIndex);
  const skinWeight =
    source.skinWeight instanceof Uint8Array || source.skinWeight instanceof Uint16Array
      ? source.skinWeight
      : floatArray(source.skinWeight);
  if (
    (source.skinIndex !== undefined && skinIndex === undefined) ||
    (source.skinWeight !== undefined && skinWeight === undefined)
  )
    return undefined;
  if (skinIndex !== undefined) attributes.skinIndex = skinIndex;
  if (skinWeight !== undefined) attributes.skinWeight = skinWeight;
  if (source.tangentFrame !== undefined) {
    const value = source.tangentFrame;
    if (value instanceof Uint32Array) attributes.tangentFrame = value;
    else if (
      Array.isArray(value) &&
      value.every((word) => Number.isInteger(word) && word >= 0 && word <= 0xffffffff)
    )
      attributes.tangentFrame = new Uint32Array(value);
    else return undefined;
  }
  return attributes;
}

function admitsCardLayoutFor(
  parts: MeshParts,
  submeshes: readonly Submesh[],
  attributes: VertexAttributeMap,
): boolean {
  if (parts.submeshes?.some((section) => section.cardLayout !== undefined)) return false;
  return (
    parts.cardLayout === undefined ||
    (validateMeshCardLayout(parts.cardLayout).ok &&
      admitsMeshCardLayout({
        submeshes,
        morphTargets: parts.morphTargets,
        skinIndex: attributes.skinIndex,
      }))
  );
}

/** Splits interleaved UV sets beyond the first into their own attribute streams. */
function unpackExtraUvSets(
  attributes: VertexAttributeMap,
  vertices: Float32Array,
  stride: number,
  uvSetCount: number,
): boolean {
  const vertexCount = vertices.length / stride;
  const hasSkin = stride === 18 + (uvSetCount - 1) * 2;
  const firstOffset = hasSkin ? 18 : PROCEDURAL_FLOATS_PER_VERTEX;
  for (let set = 1; set < uvSetCount; set += 1) {
    const key = EXTRA_UV_KEYS[set - 1];
    if (key === undefined) return false;
    const values = new Float32Array(vertexCount * 2);
    const sourceOffset = firstOffset + (set - 1) * 2;
    for (let vertex = 0; vertex < vertexCount; vertex += 1) {
      const source = vertex * stride + sourceOffset;
      values[vertex * 2] = vertices[source] ?? 0;
      values[vertex * 2 + 1] = vertices[source + 1] ?? 0;
    }
    attributes[key] = values;
  }
  return true;
}

interface MeshStreams {
  readonly attributeStorage?: 'interleaved' | 'static-streams';
  readonly vertices: Float32Array;
  readonly indices: Uint16Array | Uint32Array | undefined;
  readonly attributes: VertexAttributeMap;
  readonly stride: number;
  readonly submeshes: readonly Submesh[];
}

/** Vertex, index and attribute streams plus the submesh table that partitions them. */
function meshStreamsFor(parts: MeshParts): MeshStreams | undefined {
  const vertices = floatArray(parts.vertices);
  if (vertices === undefined) return undefined;
  const indices = indexArray(parts.indices);
  if (parts.indices !== undefined && indices === undefined && !isEmptyIndexSource(parts.indices))
    return undefined;
  const attributes = vertexAttributesFor(parts.attributes);
  if (attributes === undefined) return undefined;
  const stride = parts.floatsPerVertex ?? 0;
  const vertexCount = stride > 0 ? vertices.length / stride : vertices.length;
  const submeshes = submeshesFor(parts.submeshes, vertexCount, indices?.length ?? 0);
  const uvSetCount = parts.uvSetCount ?? 1;
  if (stride > 0 && uvSetCount > 1 && !unpackExtraUvSets(attributes, vertices, stride, uvSetCount))
    return undefined;
  return {
    vertices,
    indices,
    attributes,
    stride,
    submeshes,
    ...(parts.attributeStorage === undefined ? {} : { attributeStorage: parts.attributeStorage }),
  };
}

interface MorphStreams {
  readonly targets: readonly MorphTarget[] | undefined;
  readonly weights: Float32Array | undefined;
}

function morphStreamsFor(parts: MeshParts): MorphStreams | undefined {
  const targets = morphTargets(parts.morphTargets);
  const weights = floatArray(parts.morphWeights);
  if (
    (parts.morphTargets !== undefined && targets === undefined) ||
    (parts.morphWeights !== undefined && weights === undefined)
  )
    return undefined;
  if (targets !== undefined && weights !== undefined && targets.length !== weights.length)
    return undefined;
  return { targets, weights };
}

function collisionFor(
  raw: unknown,
  streams: MeshStreams,
  materialSlots: readonly MeshMaterialSlot[],
  morph: readonly MorphTarget[] | undefined,
): ReturnType<typeof validateMeshCollisionAttachment> | undefined {
  if (raw === undefined) return undefined;
  return validateMeshCollisionAttachment(
    {
      kind: 'mesh',
      ...(streams.attributeStorage === undefined
        ? {}
        : { attributeStorage: streams.attributeStorage }),
      vertices: streams.vertices,
      attributes: streams.attributes,
      submeshes: streams.submeshes,
      materialSlots,
      ...(streams.indices === undefined ? {} : { indices: streams.indices }),
      ...(morph === undefined ? {} : { morphTargets: morph }),
    },
    raw,
  );
}

function meshBoundsFor(parts: MeshParts, streams: MeshStreams): Float32Array | undefined {
  const { vertices, stride } = streams;
  return (
    floatArray(parts.aabb) ??
    (parts.attributeStorage === 'static-streams'
      ? deriveAabb(vertices.subarray(0, (vertices.length / stride) * 3), 3)
      : deriveAabb(vertices, stride))
  );
}

function meshFromParts(parts: MeshParts, refs: readonly string[]): MeshAsset | undefined {
  const streams = meshStreamsFor(parts);
  if (streams === undefined) return undefined;
  const { vertices, indices, attributes, submeshes } = streams;
  if (!admitsCardLayoutFor(parts, submeshes, attributes)) return undefined;
  const materialSlots = materialSlotsFor(parts.materialSlots, submeshes, refs);
  if (materialSlots === undefined) return undefined;
  const aabb = meshBoundsFor(parts, streams);
  if (aabb === undefined) return undefined;
  const morph = morphStreamsFor(parts);
  if (morph === undefined) return undefined;
  const lods = meshLods(parts.lods, refs);
  const lodHysteresis = parts.lodHysteresis;
  if (lods === false || (lodHysteresis !== undefined && !isValidLodHysteresis(lodHysteresis)))
    return undefined;
  const collision = collisionFor(parts.collision, streams, materialSlots, morph.targets);
  if (collision !== undefined && !collision.ok) return undefined;
  const mesh: MeshAsset = {
    kind: 'mesh',
    ...(parts.attributeStorage === undefined ? {} : { attributeStorage: parts.attributeStorage }),
    vertices,
    ...(indices === undefined ? {} : { indices }),
    attributes,
    aabb,
    submeshes,
    ...(collision?.ok ? { collision: collision.value } : {}),
    ...(parts.cardLayout === undefined ? {} : { cardLayout: parts.cardLayout }),
    materialSlots,
    ...(morph.targets === undefined ? {} : { morphTargets: morph.targets }),
    ...(morph.weights === undefined ? {} : { morphWeights: morph.weights }),
    ...(lods === undefined ? {} : { lods }),
    ...(lodHysteresis === undefined ? {} : { lodHysteresis }),
  };
  return prepareMeshData(mesh, 'mesh').ok ? mesh : undefined;
}

export function decodeMeshBinary(
  bytes: Uint8Array,
  refs: readonly string[],
  storage: 'channels' | 'interleaved' | 'native' = 'channels',
): MeshAsset | undefined {
  const decoded = unpackMeshBinForAsset(bytes, '<mesh binary>', storage);
  if (!decoded.ok) return undefined;
  return meshFromParts(
    {
      ...decoded.value,
      floatsPerVertex: decoded.value.projection.arrayStride / Float32Array.BYTES_PER_ELEMENT,
    },
    refs,
  );
}

function meshPayloadFloatsPerVertex(attributes: unknown): number {
  const sourceAttributes =
    attributes !== null && typeof attributes === 'object'
      ? (attributes as VertexAttributeMap)
      : undefined;
  const projection =
    sourceAttributes === undefined ? undefined : deriveVertexLayoutProjection(sourceAttributes);
  return projection === undefined || projection.attributes.length === 0
    ? PROCEDURAL_FLOATS_PER_VERTEX
    : projection.arrayStride / Float32Array.BYTES_PER_ELEMENT;
}

export function normalizeMeshPayload(
  payload: unknown,
  refs: readonly string[],
): MeshAsset | undefined {
  if (!isRecord(payload)) return undefined;
  if (payload.kind !== 'mesh' || payload.distanceField !== undefined) return undefined;
  const attributeStorage = payload.attributeStorage;
  if (attributeStorage !== undefined && attributeStorage !== 'interleaved') return undefined;
  const { uvSetCount: _ignored, ...rest } = payload;
  return meshFromParts(
    {
      ...rest,
      ...(attributeStorage === undefined ? {} : { attributeStorage }),
      vertices: payload.vertices,
      submeshes: Array.isArray(payload.submeshes)
        ? (payload.submeshes as Record<string, unknown>[])
        : [],
      ...(Array.isArray(payload.materialSlots)
        ? { materialSlots: payload.materialSlots as PackedMaterialSlots }
        : {}),
      floatsPerVertex: meshPayloadFloatsPerVertex(payload.attributes),
    } as MeshParts,
    refs,
  );
}
