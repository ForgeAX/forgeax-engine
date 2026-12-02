import { box3 } from '@forgeax/engine-math';
import {
  AssetError,
  err,
  type MeshAsset,
  ok,
  type Result,
  type VertexAttributeMap,
} from '@forgeax/engine-types';
import { cross, dot, point, sub, type Vec } from './deformation-math';
import { copyMeshAttribute } from './mesh-storage';
import { packInterleavedVertexAttributes } from './vertex-attribute-layout';

const WELD_EPSILON = 1e-4;
const DEFAULT_THRESHOLD_DEGREES = 1;

interface Endpoint {
  readonly value: Vec;
  readonly exactKey: string;
  readonly weldKey: string;
}

interface Triangle {
  readonly a: Endpoint;
  readonly b: Endpoint;
  readonly c: Endpoint;
  readonly normal: Vec;
}

interface PreparedMesh {
  readonly triangles: readonly Triangle[];
}

interface WireEdge {
  readonly a: Endpoint;
  readonly b: Endpoint;
}

interface SurfaceEdge {
  a: Endpoint;
  b: Endpoint;
  readonly normals: Vec[];
}

function parseFailure(field: string, value: unknown, reason: string) {
  return err<AssetError>(
    new AssetError({
      code: 'asset-parse-failed',
      expected: `a valid triangle-list MeshAsset: ${reason}`,
      detail: { field, value, reason },
    }),
  );
}

const F32_BITS_BUF = new ArrayBuffer(4);
const F32_BITS_F32 = new Float32Array(F32_BITS_BUF);
const F32_BITS_U32 = new Uint32Array(F32_BITS_BUF);

function f32Bits(value: number): number {
  F32_BITS_F32[0] = value;
  return F32_BITS_U32[0] as number;
}

const zeroSign = (value: number): number => (value === 0 ? 0 : value);

function exactKey(value: Vec): string {
  return value.map((c) => f32Bits(zeroSign(c)).toString(16).padStart(8, '0')).join(':');
}

function weldKey(value: Vec): string {
  return value.map((c) => String(Math.round(zeroSign(c) / WELD_EPSILON))).join(':');
}

function endpoint(position: Vec): Endpoint {
  const value: Vec = [zeroSign(position[0]), zeroSign(position[1]), zeroSign(position[2])];
  return { value, exactKey: exactKey(value), weldKey: weldKey(value) };
}

const compareText = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const compareEndpoint = (left: Endpoint, right: Endpoint): number =>
  compareText(left.exactKey, right.exactKey);

const compareWireEdge = (left: WireEdge, right: WireEdge): number =>
  compareEndpoint(left.a, right.a) || compareEndpoint(left.b, right.b);

const compareSurfaceEdge = (left: SurfaceEdge, right: SurfaceEdge): number =>
  compareText(left.a.weldKey, right.a.weldKey) || compareText(left.b.weldKey, right.b.weldKey);

function validatePosition(source: MeshAsset): Result<Float32Array, AssetError> {
  if (source === null || typeof source !== 'object' || source.kind !== 'mesh')
    return parseFailure('kind', source?.kind, 'kind must be mesh');
  const bad = (value: unknown, reason: string) =>
    parseFailure('attributes.position', value, reason);
  const raw =
    source.attributeStorage === 'interleaved'
      ? copyMeshAttribute(source, 'position')
      : source.attributes?.position;
  if (raw === undefined) return bad(undefined, 'position is required');
  if (raw instanceof ArrayBuffer) {
    if (raw.byteLength % 4 !== 0)
      return bad(raw.byteLength, 'ArrayBuffer byte length must align to f32');
  } else if (!(raw instanceof Float32Array)) {
    return bad(
      raw === null ? null : typeof raw,
      'position storage must be Float32Array or ArrayBuffer',
    );
  }
  const position = raw instanceof Float32Array ? raw : new Float32Array(raw);
  if (position.length % 3 !== 0)
    return bad(position.length, 'position length must be divisible by 3');
  for (let index = 0; index < position.length; index += 1) {
    const value = position[index] as number;
    if (!Number.isFinite(value)) return bad(value, `position[${index}] must be finite`);
  }
  return ok(position);
}

function validateThreshold(threshold: number): Result<number, AssetError> {
  return Number.isFinite(threshold) && threshold >= 0 && threshold <= 180
    ? ok(threshold)
    : parseFailure('thresholdAngleDegrees', threshold, 'threshold must be finite and in [0, 180]');
}

function validateSubmeshEntry(
  submesh: MeshAsset['submeshes'][number] | undefined,
  index: number,
  indexed: boolean,
  positionCount: number,
): Result<void, AssetError> {
  const bad = (prop: string, value: unknown, reason: string) =>
    parseFailure(`submeshes[${index}].${prop}`, value, reason);
  if (submesh === undefined || submesh === null || submesh.topology !== 'triangle-list')
    return bad('topology', submesh?.topology, 'topology must be triangle-list');
  if (!Number.isInteger(submesh.indexOffset) || submesh.indexOffset < 0)
    return bad('indexOffset', submesh.indexOffset, 'index offset must be a non-negative integer');
  if (!Number.isInteger(submesh.indexCount) || submesh.indexCount < 0)
    return bad('indexCount', submesh.indexCount, 'index count must be a non-negative integer');
  if (
    !Number.isInteger(submesh.vertexCount) ||
    submesh.vertexCount < 0 ||
    submesh.vertexCount > positionCount
  )
    return bad(
      'vertexCount',
      submesh.vertexCount,
      'vertex count must be an integer within position count',
    );
  if (submesh.indexCount % 3 !== 0)
    return bad('indexCount', submesh.indexCount, 'index count must be divisible by 3');
  if (!indexed && submesh.indexOffset !== 0)
    return bad('indexOffset', submesh.indexOffset, 'non-indexed submesh index offset must be zero');
  if (!indexed && submesh.indexCount !== 0)
    return bad('indexCount', submesh.indexCount, 'non-indexed submesh index count must be zero');
  if (!indexed && submesh.vertexCount !== positionCount)
    return bad('vertexCount', submesh.vertexCount, 'non-indexed submesh must span all positions');
  return ok(undefined);
}

function validateSubmeshShape(source: MeshAsset, positionCount: number): Result<void, AssetError> {
  if (!Array.isArray(source.submeshes) || source.submeshes.length === 0)
    return parseFailure('submeshes', source.submeshes, 'at least one submesh is required');
  const indexed = source.indices !== undefined;
  if (!indexed && source.submeshes.length !== 1)
    return parseFailure(
      'submeshes',
      source.submeshes.length,
      'non-indexed meshes require one submesh',
    );
  if (!indexed && positionCount % 3 !== 0)
    return parseFailure(
      'attributes.position',
      positionCount,
      'non-indexed positions require triangle cardinality',
    );
  for (let index = 0; index < source.submeshes.length; index += 1) {
    const valid = validateSubmeshEntry(source.submeshes[index], index, indexed, positionCount);
    if (!valid.ok) return valid;
  }
  return ok(undefined);
}

function validateIndices(source: MeshAsset, positionCount: number): Result<void, AssetError> {
  const indices = source.indices;
  if (indices === undefined) return ok(undefined);
  if (!(indices instanceof Uint16Array) && !(indices instanceof Uint32Array)) {
    return parseFailure('indices', indices, 'indices storage must be Uint16Array or Uint32Array');
  }
  for (let index = 0; index < source.submeshes.length; index += 1) {
    const submesh = source.submeshes[index];
    if (submesh === undefined) continue;
    if (submesh.indexOffset + submesh.indexCount > indices.length) {
      return parseFailure(
        `submeshes[${index}]`,
        submesh,
        'submesh index range exceeds indices length',
      );
    }
    for (
      let offset = submesh.indexOffset;
      offset < submesh.indexOffset + submesh.indexCount;
      offset += 1
    ) {
      const value = indices[offset] as number;
      if (!Number.isInteger(value) || value < 0 || value >= positionCount) {
        return parseFailure(`indices[${offset}]`, value, 'index must address a position vertex');
      }
    }
  }
  return ok(undefined);
}

function triangleNormal(a: Vec, b: Vec, c: Vec): Vec | undefined {
  const normal = cross(sub(b, a), sub(c, a));
  const length = Math.hypot(normal[0], normal[1], normal[2]);
  if (!Number.isFinite(length) || length === 0) return undefined;
  return [normal[0] / length, normal[1] / length, normal[2] / length];
}

function makeTriangle(
  position: Float32Array,
  indices: readonly [number, number, number],
): Triangle | undefined {
  const a = endpoint(point(position, indices[0] * 3));
  const b = endpoint(point(position, indices[1] * 3));
  const c = endpoint(point(position, indices[2] * 3));
  const normal = triangleNormal(a.value, b.value, c.value);
  return normal === undefined ? undefined : { a, b, c, normal };
}

function collectTriangles(source: MeshAsset, position: Float32Array): Triangle[] {
  const triangles: Triangle[] = [];
  const indices = source.indices;
  for (const submesh of source.submeshes) {
    const start = indices === undefined ? 0 : submesh.indexOffset;
    const end = start + (indices === undefined ? submesh.vertexCount : submesh.indexCount);
    for (let offset = start; offset < end; offset += 3) {
      const ids: [number, number, number] =
        indices === undefined
          ? [offset, offset + 1, offset + 2]
          : [
              indices[offset] as number,
              indices[offset + 1] as number,
              indices[offset + 2] as number,
            ];
      const triangle = makeTriangle(position, ids);
      if (triangle !== undefined) triangles.push(triangle);
    }
  }
  return triangles;
}

function prepare(source: MeshAsset, threshold?: number): Result<PreparedMesh, AssetError> {
  const positionResult = validatePosition(source);
  if (!positionResult.ok) return positionResult;
  if (threshold !== undefined) {
    const thresholdResult = validateThreshold(threshold);
    if (!thresholdResult.ok) return thresholdResult;
  }
  const submeshResult = validateSubmeshShape(source, positionResult.value.length / 3);
  if (!submeshResult.ok) return submeshResult;
  const indexResult = validateIndices(source, positionResult.value.length / 3);
  if (!indexResult.ok) return indexResult;
  return ok({ triangles: collectTriangles(source, positionResult.value) });
}

function visitTriangleEdges(
  triangles: readonly Triangle[],
  visit: (left: Endpoint, right: Endpoint, normal: Vec) => void,
): void {
  for (const triangle of triangles) {
    visit(triangle.a, triangle.b, triangle.normal);
    visit(triangle.b, triangle.c, triangle.normal);
    visit(triangle.c, triangle.a, triangle.normal);
  }
}

function collectWireEdges(triangles: readonly Triangle[]): WireEdge[] {
  const edges = new Map<string, WireEdge>();
  visitTriangleEdges(triangles, (left, right) => {
    if (left.exactKey === right.exactKey) return;
    const [a, b] = compareEndpoint(left, right) < 0 ? [left, right] : [right, left];
    const key = `${a.exactKey}|${b.exactKey}`;
    if (!edges.has(key)) edges.set(key, { a, b });
  });
  return Array.from(edges.values()).sort(compareWireEdge);
}

function collectSurfaceEdges(triangles: readonly Triangle[]): SurfaceEdge[] {
  const edges = new Map<string, SurfaceEdge>();
  visitTriangleEdges(triangles, (left, right, normal) => {
    if (left.weldKey === right.weldKey) return;
    const [a, b] = compareText(left.weldKey, right.weldKey) < 0 ? [left, right] : [right, left];
    const key = `${a.weldKey}|${b.weldKey}`;
    const current = edges.get(key);
    if (current === undefined) {
      edges.set(key, { a, b, normals: [normal] });
      return;
    }
    if (compareEndpoint(a, current.a) < 0) current.a = a;
    if (compareEndpoint(b, current.b) < 0) current.b = b;
    current.normals.push(normal);
  });
  return Array.from(edges.values()).sort(compareSurfaceEdge);
}

function keepSurfaceEdge(edge: SurfaceEdge, thresholdDegrees: number): boolean {
  if (edge.normals.length !== 2) return true;
  const [first, second] = edge.normals;
  if (first === undefined || second === undefined) return true;
  return (
    Math.min(1, Math.max(-1, dot(first, second))) <= Math.cos((thresholdDegrees * Math.PI) / 180)
  );
}

function lineMesh(edges: readonly WireEdge[]): Result<MeshAsset, AssetError> {
  const positions = new Float32Array(edges.length * 6);
  for (let edgeIndex = 0; edgeIndex < edges.length; edgeIndex += 1) {
    const edge = edges[edgeIndex] as WireEdge;
    positions.set(edge.a.value, edgeIndex * 6);
    positions.set(edge.b.value, edgeIndex * 6 + 3);
  }
  const vertexCount = positions.length / 3;
  const attributes: VertexAttributeMap = {
    position: positions,
    normal: new Float32Array(vertexCount * 3),
    uv: new Float32Array(vertexCount * 2),
    tangent: new Float32Array(vertexCount * 4),
  };
  const packed = packInterleavedVertexAttributes(attributes, vertexCount);
  if (!packed.ok) return err(packed.error);
  return ok({
    kind: 'mesh',
    vertices: packed.value.vertices,
    attributes,
    submeshes: [
      {
        indexOffset: 0,
        indexCount: 0,
        vertexCount,
        topology: 'line-list',
        materialSlot: 0,
      },
    ],
    materialSlots: [{ slotName: 'Default' }],
    aabb: box3.fromPositions(box3.create(), positions),
  });
}

/** Convert every unique exact triangle edge into a sorted non-indexed line carrier. */
export function createWireframeGeometry(source: MeshAsset): Result<MeshAsset, AssetError> {
  const prepared = prepare(source);
  if (!prepared.ok) return prepared;
  return lineMesh(collectWireEdges(prepared.value.triangles));
}

/** Convert boundary, non-manifold, and threshold-surviving surface edges into a line carrier. */
export function createEdgesGeometry(
  source: MeshAsset,
  thresholdAngleDegrees: number = DEFAULT_THRESHOLD_DEGREES,
): Result<MeshAsset, AssetError> {
  const prepared = prepare(source, thresholdAngleDegrees);
  if (!prepared.ok) return prepared;
  const edges = collectSurfaceEdges(prepared.value.triangles).filter((edge) =>
    keepSurfaceEdge(edge, thresholdAngleDegrees),
  );
  return lineMesh(edges);
}
