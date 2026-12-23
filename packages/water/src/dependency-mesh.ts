// Zero-copy attribute/index view over MeshAsset payloads with WeakMap memoization per MeshAsset.
import {
  deriveVertexLayoutProjection,
  meshAttributeWindow,
  type ReadonlyMeshAttributeWindow,
  type VertexLayoutProjection,
} from '@forgeax/engine-geometry';
import type { MeshAsset } from '@forgeax/engine-types';
import { asRecord, gpuFinite, safeInt } from './validation-schema.js';

export interface WaterDependencyMeshView {
  readonly position: ReadonlyMeshAttributeWindow;
  readonly color?: ReadonlyMeshAttributeWindow;
  readonly indices: ArrayLike<number>;
  readonly submeshes: readonly Readonly<{
    topology: string;
    indexOffset: number;
    indexCount: number;
  }>[];
}

export interface WaterMeshArrayKinds {
  readonly vertices?: 'float32' | 'uint16' | 'uint32';
  readonly indices?: 'float32' | 'uint16' | 'uint32';
  readonly attributes?: Readonly<Record<string, 'float32' | 'uint16' | 'uint32'>>;
}

type ArrayScalarKind = 'float32' | 'uint16' | 'uint32';
type MeshAttributeStorageMode = 'interleaved' | 'static-streams';

interface CandidateMeshRecord {
  readonly attributeStorage?: MeshAttributeStorageMode;
  readonly vertices?: unknown;
  readonly attributes: Record<string, unknown>;
  readonly indices?: unknown;
  readonly submeshes: readonly unknown[];
}

const DEPENDENCY_MESH_VIEW_CACHE = new WeakMap<object, WaterDependencyMeshView | null>();
const isSafeInteger = safeInt();

const isFrozenNumberArray = (value: unknown): value is readonly number[] =>
  Array.isArray(value) && Object.isFrozen(value) && value.every((item) => typeof item === 'number');

function resolveArrayKind(value: unknown, fallback?: ArrayScalarKind): ArrayScalarKind | undefined {
  if (value instanceof Float32Array) return 'float32';
  if (value instanceof Uint16Array) return 'uint16';
  if (value instanceof Uint32Array) return 'uint32';
  return isFrozenNumberArray(value) ? fallback : undefined;
}

const asFloat32Backing = (
  value: unknown,
  fallback?: ArrayScalarKind,
): ArrayLike<number> | undefined =>
  value instanceof Float32Array
    ? value
    : fallback === 'float32' && isFrozenNumberArray(value)
      ? value
      : undefined;

function hasValidPackedVertexStorage(
  mesh: CandidateMeshRecord,
  layout: VertexLayoutProjection,
  kinds?: WaterMeshArrayKinds,
): boolean {
  if (mesh.attributeStorage === undefined) return true;
  const vertices = asFloat32Backing(mesh.vertices, kinds?.vertices);
  if (!vertices || layout.arrayStride === 0 || (vertices.length * 4) % layout.arrayStride !== 0) {
    return false;
  }
  const vertexCount = (vertices.length * 4) / layout.arrayStride;
  if (!Number.isSafeInteger(vertexCount) || vertexCount <= 0) {
    return false;
  }
  return layout.attributes.every((entry) => {
    const declaration = mesh.attributes[entry.key];
    const expectedKind: ArrayScalarKind =
      entry.format === 'uint32' ? 'uint32' : entry.format === 'uint16x4' ? 'uint16' : 'float32';
    return (
      resolveArrayKind(declaration, kinds?.attributes?.[entry.key]) === expectedKind &&
      (declaration as ArrayLike<number>).length === 0
    );
  });
}

function validateFiniteWindow(
  win: ReadonlyMeshAttributeWindow,
): ReadonlyMeshAttributeWindow | undefined {
  if (!Number.isSafeInteger(win.count) || win.count <= 0) return undefined;
  if (
    win.offset < 0 ||
    win.offset + (win.count - 1) * win.stride + win.components > win.data.length
  ) {
    return undefined;
  }
  for (let vertex = 0; vertex < win.count; vertex++) {
    const base = win.offset + vertex * win.stride;
    for (let channel = 0; channel < win.components; channel++) {
      if (!gpuFinite(win.data[base + channel])) return undefined;
    }
  }
  return Object.freeze({
    data: win.data,
    offset: win.offset,
    stride: win.stride,
    components: win.components,
    count: win.count,
  });
}

function extractFloatAttributeWindow(
  mesh: CandidateMeshRecord,
  layout: VertexLayoutProjection,
  attributeKey: 'position' | 'color',
  kinds?: WaterMeshArrayKinds,
): ReadonlyMeshAttributeWindow | undefined {
  const layoutEntry = layout.attributes.find((attr) => attr.key === attributeKey);
  const attrKind = kinds?.attributes?.[attributeKey];
  if (!layoutEntry || resolveArrayKind(mesh.attributes[attributeKey], attrKind) !== 'float32') {
    return undefined;
  }

  if (mesh.attributeStorage === 'static-streams') {
    if (!(mesh.vertices instanceof Float32Array)) return undefined;
    const win = meshAttributeWindow(
      mesh as unknown as Pick<MeshAsset, 'vertices' | 'attributes' | 'attributeStorage'>,
      attributeKey,
    );
    if (!win || !(win.data instanceof Float32Array)) return undefined;
    return validateFiniteWindow(win);
  }

  const interleaved = mesh.attributeStorage === 'interleaved';
  const backing = interleaved
    ? asFloat32Backing(mesh.vertices, kinds?.vertices)
    : asFloat32Backing(mesh.attributes[attributeKey], attrKind);
  if (!backing) return undefined;
  const components = layoutEntry.byteLength / 4;
  const stride = interleaved ? layout.arrayStride / 4 : components;
  const count = backing.length / stride;
  const offset = interleaved ? layoutEntry.offset / 4 : 0;
  return validateFiniteWindow({ data: backing, offset, stride, components, count });
}

function validateMeshIndices(
  rawIndices: unknown,
  vertexCount: number,
  kinds?: WaterMeshArrayKinds,
): ArrayLike<number> | undefined {
  const kind = resolveArrayKind(rawIndices, kinds?.indices);
  const maxIndex = kind === 'uint16' ? 0xffff : kind === 'uint32' ? 0xffffffff : -1;
  if (maxIndex < 0) return undefined;
  const indices = rawIndices as ArrayLike<number>;
  if (indices.length === 0) return undefined;
  const maxValid = Math.min(maxIndex, vertexCount - 1);
  for (let i = 0; i < indices.length; i++) {
    const index = indices[i];
    if (!isSafeInteger(index) || (index as number) > maxValid) return undefined;
  }
  return indices;
}

function validateTriangleSubmeshes(
  submeshes: readonly unknown[],
  indexCount: number,
): submeshes is WaterDependencyMeshView['submeshes'] {
  let hasTriangles = false;
  for (const entry of submeshes) {
    const submesh = asRecord(entry);
    if (
      !submesh ||
      typeof submesh.topology !== 'string' ||
      !isSafeInteger(submesh.indexOffset) ||
      !isSafeInteger(submesh.indexCount) ||
      submesh.indexOffset + submesh.indexCount > indexCount
    ) {
      return false;
    }
    if (submesh.topology === 'triangle-list') {
      if (submesh.indexCount % 3 !== 0) return false;
      hasTriangles ||= submesh.indexCount > 0;
    }
  }
  return hasTriangles;
}

function buildUnmemoizedMeshView(
  value: unknown,
  kinds?: WaterMeshArrayKinds,
): WaterDependencyMeshView | undefined {
  const record = asRecord(value);
  if (
    record?.kind !== 'mesh' ||
    !asRecord(record.attributes) ||
    !Array.isArray(record.submeshes) ||
    (record.attributeStorage !== undefined &&
      record.attributeStorage !== 'interleaved' &&
      record.attributeStorage !== 'static-streams')
  ) {
    return undefined;
  }
  const mesh = record as CandidateMeshRecord;
  const layout = deriveVertexLayoutProjection(
    mesh.attributes as Parameters<typeof deriveVertexLayoutProjection>[0],
  );
  if (!hasValidPackedVertexStorage(mesh, layout, kinds)) return undefined;
  const position = extractFloatAttributeWindow(mesh, layout, 'position', kinds);
  const color = extractFloatAttributeWindow(mesh, layout, 'color', kinds);
  if (
    !position ||
    (mesh.attributes.color !== undefined && (!color || color.count !== position.count))
  ) {
    return undefined;
  }
  const indices = validateMeshIndices(mesh.indices, position.count, kinds);
  if (!indices || !validateTriangleSubmeshes(mesh.submeshes, indices.length)) return undefined;
  return Object.freeze({
    position,
    ...(color ? { color } : {}),
    indices,
    submeshes: mesh.submeshes,
  });
}

/** Zero-copy view over native MeshAsset TypedArrays, memoized per MeshAsset object via WeakMap. */
export function waterDependencyMeshView(
  value: unknown,
  kinds?: WaterMeshArrayKinds,
): WaterDependencyMeshView | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if (kinds !== undefined) return buildUnmemoizedMeshView(value, kinds);
  const cached = DEPENDENCY_MESH_VIEW_CACHE.get(value);
  if (cached !== undefined) return cached ?? undefined;
  const computed = buildUnmemoizedMeshView(value);
  DEPENDENCY_MESH_VIEW_CACHE.set(value, computed ?? null);
  return computed;
}
