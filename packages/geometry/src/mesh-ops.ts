// @forgeax/engine-geometry - Pure-TS geometry transform and merge utilities.
//
// Operates on canonical MeshAsset values (unpacked, interleaved, static-streams,
// or packed tangentFrame) without mutating inputs, returning Result<MeshAsset, AssetError>.

import { box3, type EulerOrder, type Mat4, mat4, type Quat, quat } from '@forgeax/engine-math';
import {
  type AssetError,
  err,
  type MeshAsset,
  type MeshMaterialSlot,
  ok,
  type PrimitiveTopology,
  type Result,
  type Submesh,
  type VertexAttributeMap,
} from '@forgeax/engine-types';
import { geometryError } from './contour';
import { copyMeshAttribute, copyMeshAttributeStorage } from './mesh-storage';
import { computeTangentVec4, writeNormalPlaneTangent } from './tangent';
import { packInterleavedVertexAttributes } from './vertex-attribute-layout';

interface InvertibleTransform {
  readonly m: Readonly<ArrayLike<number>>;
  readonly n00: number;
  readonly n01: number;
  readonly n02: number;
  readonly n10: number;
  readonly n11: number;
  readonly n12: number;
  readonly n20: number;
  readonly n21: number;
  readonly n22: number;
  readonly reflected: boolean;
}

function parseInvertibleMatrix(
  matrix: Readonly<ArrayLike<number>>,
): Result<InvertibleTransform, AssetError> {
  if (matrix.length < 16) {
    return err(geometryError('matrix', 'must have at least 16 column-major entries'));
  }
  for (let i = 0; i < 16; i++) {
    if (!Number.isFinite(matrix[i])) {
      return err(geometryError('matrix', 'all 16 matrix entries must be finite'));
    }
  }
  const m0 = matrix[0] as number;
  const m1 = matrix[1] as number;
  const m2 = matrix[2] as number;
  const m4 = matrix[4] as number;
  const m5 = matrix[5] as number;
  const m6 = matrix[6] as number;
  const m8 = matrix[8] as number;
  const m9 = matrix[9] as number;
  const m10 = matrix[10] as number;

  // Cofactor matrix of upper 3x3 A = [[m0, m4, m8], [m1, m5, m9], [m2, m6, m10]].
  // Inverse-transpose (A^-1)^T = (1 / det) * C.
  const c00 = m5 * m10 - m9 * m6;
  const c01 = m9 * m2 - m1 * m10;
  const c02 = m1 * m6 - m5 * m2;
  const c10 = m8 * m6 - m4 * m10;
  const c11 = m0 * m10 - m8 * m2;
  const c12 = m4 * m2 - m0 * m6;
  const c20 = m4 * m9 - m8 * m5;
  const c21 = m8 * m1 - m0 * m9;
  const c22 = m0 * m5 - m4 * m1;
  const det = m0 * c00 + m4 * c01 + m8 * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    return err(
      geometryError('matrix', 'upper 3x3 transform must be invertible (non-zero determinant)'),
    );
  }
  const invDet = 1 / det;
  return ok({
    m: matrix,
    n00: c00 * invDet,
    n01: c01 * invDet,
    n02: c02 * invDet,
    n10: c10 * invDet,
    n11: c11 * invDet,
    n12: c12 * invDet,
    n20: c20 * invDet,
    n21: c21 * invDet,
    n22: c22 * invDet,
    reflected: det < 0,
  });
}

function transformPositions(
  srcPosition: Float32Array,
  matrix: Readonly<ArrayLike<number>>,
  vertexCount: number,
): Float32Array {
  const m0 = matrix[0] as number;
  const m1 = matrix[1] as number;
  const m2 = matrix[2] as number;
  const m3 = matrix[3] as number;
  const m4 = matrix[4] as number;
  const m5 = matrix[5] as number;
  const m6 = matrix[6] as number;
  const m7 = matrix[7] as number;
  const m8 = matrix[8] as number;
  const m9 = matrix[9] as number;
  const m10 = matrix[10] as number;
  const m11 = matrix[11] as number;
  const m12 = matrix[12] as number;
  const m13 = matrix[13] as number;
  const m14 = matrix[14] as number;
  const m15 = matrix[15] as number;

  const position = new Float32Array(srcPosition.length);
  for (let i = 0; i < vertexCount; i++) {
    const o = i * 3;
    const x = srcPosition[o] as number;
    const y = srcPosition[o + 1] as number;
    const z = srcPosition[o + 2] as number;
    const w = m3 * x + m7 * y + m11 * z + m15;
    const invW = w !== 1 && w !== 0 ? 1 / w : 1;
    position[o] = (m0 * x + m4 * y + m8 * z + m12) * invW;
    position[o + 1] = (m1 * x + m5 * y + m9 * z + m13) * invW;
    position[o + 2] = (m2 * x + m6 * y + m10 * z + m14) * invW;
  }
  return position;
}

function transformNormals(
  srcNormal: Float32Array,
  t: InvertibleTransform,
  vertexCount: number,
): Float32Array {
  const normal = new Float32Array(srcNormal.length);
  for (let i = 0; i < vertexCount; i++) {
    const o = i * 3;
    const nx = srcNormal[o] as number;
    const ny = srcNormal[o + 1] as number;
    const nz = srcNormal[o + 2] as number;
    const tx = t.n00 * nx + t.n01 * ny + t.n02 * nz;
    const ty = t.n10 * nx + t.n11 * ny + t.n12 * nz;
    const tz = t.n20 * nx + t.n21 * ny + t.n22 * nz;
    const len = Math.hypot(tx, ty, tz) || 1;
    normal[o] = tx / len;
    normal[o + 1] = ty / len;
    normal[o + 2] = tz / len;
  }
  return normal;
}

function transformTangents(
  srcTangent: Float32Array,
  t: InvertibleTransform,
  normal: Float32Array | undefined,
  vertexCount: number,
): Float32Array {
  const m0 = t.m[0] as number;
  const m1 = t.m[1] as number;
  const m2 = t.m[2] as number;
  const m4 = t.m[4] as number;
  const m5 = t.m[5] as number;
  const m6 = t.m[6] as number;
  const m8 = t.m[8] as number;
  const m9 = t.m[9] as number;
  const m10 = t.m[10] as number;

  const tangent = new Float32Array(srcTangent.length);
  for (let i = 0; i < vertexCount; i++) {
    const o = i * 4;
    const tx = srcTangent[o] as number;
    const ty = srcTangent[o + 1] as number;
    const tz = srcTangent[o + 2] as number;
    const tw = srcTangent[o + 3] as number;
    let rx = m0 * tx + m4 * ty + m8 * tz;
    let ry = m1 * tx + m5 * ty + m9 * tz;
    let rz = m2 * tx + m6 * ty + m10 * tz;
    if (normal !== undefined) {
      const nx = normal[i * 3] as number;
      const ny = normal[i * 3 + 1] as number;
      const nz = normal[i * 3 + 2] as number;
      const proj = rx * nx + ry * ny + rz * nz;
      rx -= proj * nx;
      ry -= proj * ny;
      rz -= proj * nz;
    }
    const len = Math.hypot(rx, ry, rz);
    if (len > 1e-8) {
      tangent[o] = rx / len;
      tangent[o + 1] = ry / len;
      tangent[o + 2] = rz / len;
    } else if (normal !== undefined) {
      writeNormalPlaneTangent(
        tangent,
        o,
        normal[i * 3] as number,
        normal[i * 3 + 1] as number,
        normal[i * 3 + 2] as number,
      );
    } else {
      tangent[o] = 1;
      tangent[o + 1] = 0;
      tangent[o + 2] = 0;
    }
    tangent[o + 3] = t.reflected ? -tw : tw;
  }
  return tangent;
}

function copyOptionalMeshAttributes(mesh: MeshAsset, attributes: VertexAttributeMap): void {
  const srcColor = copyMeshAttribute(mesh, 'color');
  if (srcColor !== undefined) attributes.color = srcColor;
  const srcUv1 = copyMeshAttribute(mesh, 'uv1');
  if (srcUv1 !== undefined) attributes.uv1 = srcUv1;
  const srcSkinIndex = copyMeshAttributeStorage(mesh, 'skinIndex');
  if (srcSkinIndex instanceof Uint16Array) attributes.skinIndex = srcSkinIndex;
  const srcSkinWeight = copyMeshAttributeStorage(mesh, 'skinWeight');
  if (
    srcSkinWeight instanceof Float32Array ||
    srcSkinWeight instanceof Uint8Array ||
    srcSkinWeight instanceof Uint16Array
  ) {
    attributes.skinWeight = srcSkinWeight;
  }
}

function copyAndReflectIndices(
  mesh: MeshAsset,
  vertexCount: number,
  reflected: boolean,
): Uint16Array | Uint32Array | undefined {
  if (mesh.indices === undefined) return undefined;
  const indices =
    mesh.indices instanceof Uint16Array
      ? new Uint16Array(mesh.indices)
      : new Uint32Array(mesh.indices);
  if (!reflected) return indices;
  const submeshes = mesh.submeshes ?? [
    {
      indexOffset: 0,
      indexCount: indices.length,
      vertexCount,
      topology: 'triangle-list' as const,
      materialSlot: 0,
    },
  ];
  for (const sm of submeshes) {
    if ((sm.topology ?? 'triangle-list') !== 'triangle-list') continue;
    const start = sm.indexOffset;
    const end = start + sm.indexCount;
    for (let t = start; t + 2 < end; t += 3) {
      const tmp = indices[t + 1] as number;
      indices[t + 1] = indices[t + 2] as number;
      indices[t + 2] = tmp;
    }
  }
  return indices;
}

/** Ergonomic translation / rotation / scale descriptor accepted by `transformGeometry`, `GeometryBatcher.addTransformed`, and `InstanceBatcher.add`. */
export interface GeometryTransformTRS {
  readonly pos?: readonly [number, number, number];
  /** Alias for `pos` (directly accepts `SurfaceFrameTrs`, `PlacementFrameTrs`, and `BranchAnchorTrs`). */
  readonly position?: readonly [number, number, number];
  readonly quat?: readonly [number, number, number, number];
  /** Alias for `quat` (directly accepts `SurfaceFrameTrs`, `PlacementFrameTrs`, and `BranchAnchorTrs`). */
  readonly rotation?: readonly [number, number, number, number];
  /** Intrinsic Euler rotation in radians (mutually exclusive with `quat` / `rotation`). */
  readonly euler?: readonly [number, number, number];
  /** Intrinsic Euler rotation order when `euler` is provided (default `'XYZ'`). */
  readonly eulerOrder?: EulerOrder;
  /** Uniform scalar or per-axis `[sx, sy, sz]` scale (default `1`). */
  readonly scale?: number | readonly [number, number, number];
}

/** Options for `orientGeometryBetween`. */
export interface OrientGeometryBetweenOptions {
  /**
   * Scale applied to the two local axes perpendicular to `axis` (default `1`).
   * Pass a single positive number for uniform cross-section scaling or `[scaleA, scaleB]`.
   */
  readonly radiusScale?: number | readonly [number, number];
  /** Local mesh axis aligned along `to - from` (default `'y'`). */
  readonly axis?: 'x' | 'y' | 'z';
}

const VALID_EULER_ORDERS: ReadonlySet<string> = new Set(['XYZ', 'XZY', 'YXZ', 'YZX', 'ZXY', 'ZYX']);

const AXIS_UNIT_VECTORS: Readonly<Record<'x' | 'y' | 'z', readonly [number, number, number]>> = {
  x: [1, 0, 0],
  y: [0, 1, 0],
  z: [0, 0, 1],
};

function isMatrixLike(value: unknown): value is Readonly<ArrayLike<number>> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'length' in value &&
    typeof (value as ArrayLike<number>).length === 'number'
  );
}

function validateFiniteTuple3(
  value: readonly [number, number, number],
  field: string,
  operation: string,
): Result<readonly [number, number, number], AssetError> {
  if (
    value.length !== 3 ||
    !Number.isFinite(value[0]) ||
    !Number.isFinite(value[1]) ||
    !Number.isFinite(value[2])
  ) {
    return err(geometryError(field, 'must be 3 finite numbers [x, y, z]', { operation }));
  }
  return ok(value);
}

function parseTrsRotation(trs: GeometryTransformTRS): Result<Quat, AssetError> {
  if (trs.quat !== undefined && trs.rotation !== undefined) {
    return err(
      geometryError('transform', 'provide either quat or rotation, not both', {
        operation: 'transformGeometry',
      }),
    );
  }
  const quatInput = trs.quat ?? trs.rotation;
  if (quatInput !== undefined && trs.euler !== undefined) {
    return err(
      geometryError('transform', 'provide either quat/rotation or euler, not both', {
        operation: 'transformGeometry',
      }),
    );
  }
  if (quatInput !== undefined) {
    const q = quatInput;
    if (
      q.length !== 4 ||
      !Number.isFinite(q[0]) ||
      !Number.isFinite(q[1]) ||
      !Number.isFinite(q[2]) ||
      !Number.isFinite(q[3])
    ) {
      return err(
        geometryError('quat', 'must be 4 finite numbers [x, y, z, w]', {
          operation: 'transformGeometry',
        }),
      );
    }
    const lenSq = q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3];
    if (lenSq < 1e-12) {
      return err(
        geometryError('quat', 'must have non-zero length', { operation: 'transformGeometry' }),
      );
    }
    return ok(quat.normalize(quat.create(), q));
  }
  if (trs.euler !== undefined) {
    const eulerRes = validateFiniteTuple3(trs.euler, 'euler', 'transformGeometry');
    if (!eulerRes.ok) return eulerRes;
    const order = trs.eulerOrder ?? 'XYZ';
    if (!VALID_EULER_ORDERS.has(order)) {
      return err(
        geometryError('eulerOrder', `unknown Euler order '${String(order)}'`, {
          operation: 'transformGeometry',
        }),
      );
    }
    return ok(quat.fromEuler(quat.create(), trs.euler[0], trs.euler[1], trs.euler[2], order));
  }
  return ok(quat.identity(quat.create()));
}

function parseTrsScale(
  scale: GeometryTransformTRS['scale'],
): Result<readonly [number, number, number], AssetError> {
  if (scale === undefined) return ok([1, 1, 1]);
  if (typeof scale === 'number') {
    if (!Number.isFinite(scale) || Math.abs(scale) < 1e-12) {
      return err(
        geometryError('scale', 'must be finite and non-zero', { operation: 'transformGeometry' }),
      );
    }
    return ok([scale, scale, scale]);
  }
  const tupleRes = validateFiniteTuple3(scale, 'scale', 'transformGeometry');
  if (!tupleRes.ok) return tupleRes;
  if (Math.abs(scale[0]) < 1e-12 || Math.abs(scale[1]) < 1e-12 || Math.abs(scale[2]) < 1e-12) {
    return err(
      geometryError('scale', 'all scale axes must be non-zero', { operation: 'transformGeometry' }),
    );
  }
  return ok(scale);
}

export function composeTrsMatrix(trs: GeometryTransformTRS): Result<Mat4, AssetError> {
  if (trs.pos !== undefined && trs.position !== undefined) {
    return err(
      geometryError('transform', 'provide either pos or position, not both', {
        operation: 'transformGeometry',
      }),
    );
  }
  const posInput = trs.pos ?? trs.position;
  const posRes =
    posInput !== undefined
      ? validateFiniteTuple3(posInput, 'pos', 'transformGeometry')
      : ok([0, 0, 0] as const);
  if (!posRes.ok) return posRes;
  const rotRes = parseTrsRotation(trs);
  if (!rotRes.ok) return rotRes;
  const scaleRes = parseTrsScale(trs.scale);
  if (!scaleRes.ok) return scaleRes;
  return ok(mat4.compose(mat4.create(), posRes.value, rotRes.value, scaleRes.value));
}

function resolveTransformInput(
  matrixOrTrs: Readonly<ArrayLike<number>> | GeometryTransformTRS,
): Result<InvertibleTransform, AssetError> {
  if (isMatrixLike(matrixOrTrs)) {
    return parseInvertibleMatrix(matrixOrTrs);
  }
  if (typeof matrixOrTrs !== 'object' || matrixOrTrs === null) {
    return err(
      geometryError(
        'transform',
        'expected a 16-entry column-major matrix or GeometryTransformTRS',
        {
          operation: 'transformGeometry',
        },
      ),
    );
  }
  const composed = composeTrsMatrix(matrixOrTrs);
  if (!composed.ok) return composed;
  return parseInvertibleMatrix(composed.value);
}

/**
 * Return a new `MeshAsset` transformed by either a column-major 4x4 matrix or an
 * ergonomic `GeometryTransformTRS` (`{ pos, quat | euler, eulerOrder, scale }`).
 * Transforms positions by the matrix, normals by the inverse-transpose upper 3x3,
 * tangents by the upper 3x3 (re-orthogonalized against the transformed normal),
 * flips triangle winding and tangent handedness on negative-determinant reflections,
 * and recomputes the local AABB. Never mutates `mesh`.
 */
export function transformGeometry(
  mesh: MeshAsset,
  matrixOrTrs: Readonly<ArrayLike<number>> | GeometryTransformTRS,
): Result<MeshAsset, AssetError> {
  const parsed = resolveTransformInput(matrixOrTrs);
  if (!parsed.ok) return parsed;
  const transform = parsed.value;

  const srcPosition = copyMeshAttribute(mesh, 'position');
  if (srcPosition === undefined || srcPosition.length < 3 || srcPosition.length % 3 !== 0) {
    return err(geometryError('mesh', 'mesh must contain finite 3-component positions'));
  }
  const vertexCount = srcPosition.length / 3;
  const position = transformPositions(srcPosition, transform.m, vertexCount);
  const attributes: VertexAttributeMap = { position };

  const srcNormal = copyMeshAttribute(mesh, 'normal');
  let normal: Float32Array | undefined;
  if (srcNormal !== undefined) {
    normal = transformNormals(srcNormal, transform, vertexCount);
    attributes.normal = normal;
  }

  const srcUv = copyMeshAttribute(mesh, 'uv');
  if (srcUv !== undefined) attributes.uv = srcUv;

  const srcTangent = copyMeshAttribute(mesh, 'tangent');
  if (srcTangent !== undefined) {
    attributes.tangent = transformTangents(srcTangent, transform, normal, vertexCount);
  }

  copyOptionalMeshAttributes(mesh, attributes);

  const packed = packInterleavedVertexAttributes(attributes, vertexCount);
  if (!packed.ok) return packed;

  const indices = copyAndReflectIndices(mesh, vertexCount, transform.reflected);
  return ok({
    kind: 'mesh',
    vertices: packed.value.vertices,
    ...(indices !== undefined ? { indices } : {}),
    attributes,
    submeshes: mesh.submeshes.map((sm) => ({ ...sm })),
    materialSlots: mesh.materialSlots.map((slot) => ({ ...slot })),
    aabb: box3.fromPositions(box3.create(), position),
  });
}

function parseRadiusScale(
  radiusScale: OrientGeometryBetweenOptions['radiusScale'],
): Result<readonly [number, number], AssetError> {
  if (radiusScale === undefined) return ok([1, 1]);
  if (typeof radiusScale === 'number') {
    if (!Number.isFinite(radiusScale) || radiusScale <= 0) {
      return err(
        geometryError('radiusScale', 'must be a finite positive number', {
          operation: 'orientGeometryBetween',
        }),
      );
    }
    return ok([radiusScale, radiusScale]);
  }
  if (
    radiusScale.length !== 2 ||
    !Number.isFinite(radiusScale[0]) ||
    radiusScale[0] <= 0 ||
    !Number.isFinite(radiusScale[1]) ||
    radiusScale[1] <= 0
  ) {
    return err(
      geometryError('radiusScale', 'must be two finite positive numbers [scaleA, scaleB]', {
        operation: 'orientGeometryBetween',
      }),
    );
  }
  return ok(radiusScale);
}

/**
 * Orient, stretch, and position a unit-length origin-centered `MeshAsset`
 * (such as `createCylinderGeometry(1, 1, 1)` or `createBoxGeometry(1, 1, 1)`)
 * so its local `+axis` (default `'+y'`) spans from `from` to `to`.
 * Positions the mesh at `(from + to) / 2`, scales `axis` by `|to - from|`,
 * and scales the two perpendicular axes by `radiusScale` (default `1`).
 * Handles anti-parallel vectors cleanly and never mutates `mesh`.
 */
export function orientGeometryBetween(
  mesh: MeshAsset,
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  options: OrientGeometryBetweenOptions = {},
): Result<MeshAsset, AssetError> {
  const matrix = composeBetweenMatrix(from, to, options);
  if (!matrix.ok) return matrix;
  return transformGeometry(mesh, matrix.value);
}

export function composeBetweenMatrix(
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  options: OrientGeometryBetweenOptions = {},
): Result<Mat4, AssetError> {
  const fromRes = validateFiniteTuple3(from, 'from', 'orientGeometryBetween');
  if (!fromRes.ok) return fromRes;
  const toRes = validateFiniteTuple3(to, 'to', 'orientGeometryBetween');
  if (!toRes.ok) return toRes;

  const axis = options.axis ?? 'y';
  if (axis !== 'x' && axis !== 'y' && axis !== 'z') {
    return err(
      geometryError('axis', "must be 'x', 'y', or 'z'", { operation: 'orientGeometryBetween' }),
    );
  }
  const radRes = parseRadiusScale(options.radiusScale);
  if (!radRes.ok) return radRes;
  const [rA, rB] = radRes.value;

  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const dz = to[2] - from[2];
  const length = Math.hypot(dx, dy, dz);
  if (!Number.isFinite(length) || length < 1e-8) {
    return err(
      geometryError('from/to', 'endpoints must be distinct (distance >= 1e-8)', {
        operation: 'orientGeometryBetween',
      }),
    );
  }

  const dir: readonly [number, number, number] = [dx / length, dy / length, dz / length];
  const mid: readonly [number, number, number] = [
    (from[0] + to[0]) * 0.5,
    (from[1] + to[1]) * 0.5,
    (from[2] + to[2]) * 0.5,
  ];
  const rotation = quat.fromUnitVectors(quat.create(), AXIS_UNIT_VECTORS[axis], dir);
  const scale: readonly [number, number, number] =
    axis === 'x' ? [length, rA, rB] : axis === 'y' ? [rA, length, rB] : [rA, rB, length];

  return ok(mat4.compose(mat4.create(), mid, rotation, scale));
}

interface ExtractedMesh {
  readonly vertexCount: number;
  readonly position: Float32Array;
  readonly normal: Float32Array | undefined;
  readonly uv: Float32Array | undefined;
  readonly tangent: Float32Array | undefined;
  readonly color: Float32Array | undefined;
  readonly uv1: Float32Array | undefined;
  readonly indices: Uint32Array;
  readonly submeshes: readonly Submesh[];
  readonly materialSlots: readonly MeshMaterialSlot[];
}

interface MergeTargetBuffers {
  readonly position: Float32Array;
  readonly normal: Float32Array | undefined;
  readonly uv: Float32Array | undefined;
  readonly tangent: Float32Array | undefined;
  readonly color: Float32Array | undefined;
  readonly uv1: Float32Array | undefined;
  readonly indices: Uint32Array;
}

function extractMeshForMerge(
  mesh: MeshAsset,
  mIdx: number,
  expectedTopology: PrimitiveTopology | undefined,
): Result<
  { readonly item: ExtractedMesh; readonly topology: PrimitiveTopology | undefined },
  AssetError
> {
  const position = copyMeshAttribute(mesh, 'position');
  if (position === undefined || position.length < 3 || position.length % 3 !== 0) {
    return err(
      geometryError(`meshes[${mIdx}]`, 'mesh must contain valid 3-component position data'),
    );
  }
  const vertexCount = position.length / 3;
  if (mesh.attributes.skinIndex !== undefined || mesh.attributes.skinWeight !== undefined) {
    return err(
      geometryError(`meshes[${mIdx}]`, 'skinned meshes are not supported by mergeGeometries'),
    );
  }

  let indices: Uint32Array;
  if (mesh.indices !== undefined) {
    indices = new Uint32Array(mesh.indices.length);
    for (let i = 0; i < mesh.indices.length; i++) {
      indices[i] = mesh.indices[i] as number;
    }
  } else {
    indices = new Uint32Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) indices[i] = i;
  }

  const submeshes: Submesh[] =
    mesh.submeshes !== undefined && mesh.submeshes.length > 0
      ? mesh.submeshes.map((sm) => ({ ...sm }))
      : [
          {
            indexOffset: 0,
            indexCount: indices.length,
            vertexCount,
            topology: 'triangle-list',
            materialSlot: 0,
          },
        ];

  let topology = expectedTopology;
  for (const sm of submeshes) {
    const smTopology = sm.topology ?? 'triangle-list';
    if (topology === undefined) {
      topology = smTopology;
    } else if (smTopology !== topology) {
      return err(
        geometryError(
          `meshes[${mIdx}]`,
          `incompatible topology '${smTopology}' (expected '${topology}')`,
        ),
      );
    }
  }

  return ok({
    item: {
      vertexCount,
      position,
      normal: copyMeshAttribute(mesh, 'normal'),
      uv: copyMeshAttribute(mesh, 'uv'),
      tangent: copyMeshAttribute(mesh, 'tangent'),
      color: copyMeshAttribute(mesh, 'color'),
      uv1: copyMeshAttribute(mesh, 'uv1'),
      indices,
      submeshes,
      materialSlots: mesh.materialSlots ?? [{ slotName: 'Default' }],
    },
    topology,
  });
}

function validateMergeAttributeCompatibility(extracted: readonly ExtractedMesh[]): Result<
  {
    readonly hasNormal: boolean;
    readonly hasUv: boolean;
    readonly hasTangent: boolean;
    readonly hasUv1: boolean;
    readonly hasAnyColor: boolean;
  },
  AssetError
> {
  const first = extracted[0] as ExtractedMesh;
  const hasNormal = first.normal !== undefined;
  const hasUv = first.uv !== undefined;
  const hasTangent = first.tangent !== undefined;
  const hasUv1 = first.uv1 !== undefined;
  const hasAnyColor = extracted.some((item) => item.color !== undefined);

  for (let mIdx = 1; mIdx < extracted.length; mIdx++) {
    const item = extracted[mIdx] as ExtractedMesh;
    if ((item.normal !== undefined) !== hasNormal) {
      return err(geometryError(`meshes[${mIdx}]`, 'incompatible normal attribute presence'));
    }
    if ((item.uv !== undefined) !== hasUv) {
      return err(geometryError(`meshes[${mIdx}]`, 'incompatible uv attribute presence'));
    }
    if ((item.tangent !== undefined) !== hasTangent) {
      return err(geometryError(`meshes[${mIdx}]`, 'incompatible tangent attribute presence'));
    }
    if ((item.uv1 !== undefined) !== hasUv1) {
      return err(geometryError(`meshes[${mIdx}]`, 'incompatible uv1 attribute presence'));
    }
  }
  return ok({ hasNormal, hasUv, hasTangent, hasUv1, hasAnyColor });
}

function writeMergedVertexColors(
  target: Float32Array,
  source: Float32Array | undefined,
  vertexOffset: number,
  vertexCount: number,
): void {
  if (source !== undefined) {
    target.set(source, vertexOffset * 4);
    return;
  }
  const base = vertexOffset * 4;
  for (let i = 0; i < vertexCount; i++) {
    target[base + i * 4] = 1;
    target[base + i * 4 + 1] = 1;
    target[base + i * 4 + 2] = 1;
    target[base + i * 4 + 3] = 1;
  }
}

function copyMeshIntoMergedBuffers(
  item: ExtractedMesh,
  targets: MergeTargetBuffers,
  vertexOffset: number,
  indexOffset: number,
  topology: PrimitiveTopology | undefined,
  rebasedSubmeshes: Submesh[],
  mergedSlots: MeshMaterialSlot[],
  maxMaterialSlot: number,
): number {
  targets.position.set(item.position, vertexOffset * 3);
  if (targets.normal !== undefined && item.normal !== undefined) {
    targets.normal.set(item.normal, vertexOffset * 3);
  }
  if (targets.uv !== undefined && item.uv !== undefined) {
    targets.uv.set(item.uv, vertexOffset * 2);
  }
  if (targets.tangent !== undefined && item.tangent !== undefined) {
    targets.tangent.set(item.tangent, vertexOffset * 4);
  }
  if (targets.color !== undefined) {
    writeMergedVertexColors(targets.color, item.color, vertexOffset, item.vertexCount);
  }
  if (targets.uv1 !== undefined && item.uv1 !== undefined) {
    targets.uv1.set(item.uv1, vertexOffset * 2);
  }

  for (let i = 0; i < item.indices.length; i++) {
    targets.indices[indexOffset + i] = (item.indices[i] as number) + vertexOffset;
  }

  let nextMaxSlot = maxMaterialSlot;
  for (const sm of item.submeshes) {
    const slot = sm.materialSlot ?? 0;
    if (slot > nextMaxSlot) nextMaxSlot = slot;
    rebasedSubmeshes.push({
      indexOffset: indexOffset + sm.indexOffset,
      indexCount: sm.indexCount,
      vertexCount: sm.vertexCount,
      topology: sm.topology ?? topology ?? 'triangle-list',
      materialSlot: slot,
    });
  }

  for (let s = 0; s < item.materialSlots.length; s++) {
    if (mergedSlots[s] === undefined) {
      mergedSlots[s] = { ...(item.materialSlots[s] as MeshMaterialSlot) };
    }
  }
  return nextMaxSlot;
}

function buildMergedVertexAttributes(targets: MergeTargetBuffers): VertexAttributeMap {
  return {
    position: targets.position,
    ...(targets.normal !== undefined ? { normal: targets.normal } : {}),
    ...(targets.uv !== undefined ? { uv: targets.uv } : {}),
    ...(targets.tangent !== undefined ? { tangent: targets.tangent } : {}),
    ...(targets.color !== undefined ? { color: targets.color } : {}),
    ...(targets.uv1 !== undefined ? { uv1: targets.uv1 } : {}),
  };
}

/**
 * Merge multiple compatible `MeshAsset` instances into a single `MeshAsset`.
 * Combines vertex attributes, rebases indices, recomputes the union AABB, and
 * collapses single-material inputs into a single draw submesh (preserving
 * distinct `materialSlot` ranges when inputs use multiple slots).
 */
export function mergeGeometries(meshes: readonly MeshAsset[]): Result<MeshAsset, AssetError> {
  if (meshes.length === 0) {
    return err(geometryError('meshes', 'must provide at least one MeshAsset'));
  }

  const extracted: ExtractedMesh[] = [];
  let topology: PrimitiveTopology | undefined;
  let totalVertices = 0;
  let totalIndices = 0;

  for (let mIdx = 0; mIdx < meshes.length; mIdx++) {
    const res = extractMeshForMerge(meshes[mIdx] as MeshAsset, mIdx, topology);
    if (!res.ok) return res;
    topology = res.value.topology;
    extracted.push(res.value.item);
    totalVertices += res.value.item.vertexCount;
    totalIndices += res.value.item.indices.length;
  }

  const compat = validateMergeAttributeCompatibility(extracted);
  if (!compat.ok) return compat;
  const { hasNormal, hasUv, hasTangent, hasUv1, hasAnyColor } = compat.value;

  const targets: MergeTargetBuffers = {
    position: new Float32Array(totalVertices * 3),
    normal: hasNormal ? new Float32Array(totalVertices * 3) : undefined,
    uv: hasUv ? new Float32Array(totalVertices * 2) : undefined,
    tangent: hasTangent ? new Float32Array(totalVertices * 4) : undefined,
    color: hasAnyColor ? new Float32Array(totalVertices * 4) : undefined,
    uv1: hasUv1 ? new Float32Array(totalVertices * 2) : undefined,
    indices: new Uint32Array(totalIndices),
  };

  const rebasedSubmeshes: Submesh[] = [];
  const mergedSlots: MeshMaterialSlot[] = [];
  let maxMaterialSlot = 0;
  let vertexOffset = 0;
  let indexOffset = 0;

  for (const item of extracted) {
    maxMaterialSlot = copyMeshIntoMergedBuffers(
      item,
      targets,
      vertexOffset,
      indexOffset,
      topology,
      rebasedSubmeshes,
      mergedSlots,
      maxMaterialSlot,
    );
    vertexOffset += item.vertexCount;
    indexOffset += item.indices.length;
  }

  const attributes = buildMergedVertexAttributes(targets);
  const packed = packInterleavedVertexAttributes(attributes, totalVertices);
  if (!packed.ok) return packed;

  const finalTopology: PrimitiveTopology = topology ?? 'triangle-list';
  const submeshes: Submesh[] =
    maxMaterialSlot === 0
      ? [
          {
            indexOffset: 0,
            indexCount: totalIndices,
            vertexCount: totalVertices,
            topology: finalTopology,
            materialSlot: 0,
          },
        ]
      : rebasedSubmeshes;

  const materialSlots: MeshMaterialSlot[] =
    maxMaterialSlot === 0
      ? [{ slotName: mergedSlots[0]?.slotName ?? 'Default' }]
      : Array.from(
          { length: maxMaterialSlot + 1 },
          (_, i) => mergedSlots[i] ?? { slotName: `Slot${i}` },
        );

  return ok({
    kind: 'mesh',
    vertices: packed.value.vertices,
    indices: targets.indices,
    attributes,
    submeshes,
    materialSlots,
    aabb: box3.fromPositions(box3.create(), targets.position),
  });
}

export interface RecomputeNormalsOptions {
  /**
   * Optional crease threshold in radians (`[0, Math.PI]`).
   * When omitted, computes smooth angle-weighted normals welded across shared positions.
   * When set, preserves crisp edges where adjacent face dihedral angles exceed `creaseAngleRad`
   * (splitting shared indexed vertices only where needed; `0` produces flat face normals).
   */
  readonly creaseAngleRad?: number;
}

export type DisplaceVertexFn = (
  position: [number, number, number],
  normal: readonly [number, number, number],
  uv: readonly [number, number],
  vertexIndex: number,
) => readonly [number, number, number] | void;

export interface DisplaceGeometryOptions extends RecomputeNormalsOptions {}

export type BoxFaceKey = '+x' | '-x' | '+y' | '-y' | '+z' | '-z';
export type BoxFaceUvRect = readonly [number, number, number, number];
export type BoxFaceUvRects = Readonly<Partial<Record<BoxFaceKey, BoxFaceUvRect>>>;

const VALID_BOX_FACES: ReadonlySet<string> = new Set(['+x', '-x', '+y', '-y', '+z', '-z']);

function computeFallbackTangents(normals: Float32Array, vertexCount: number): Float32Array {
  const tangents = new Float32Array(vertexCount * 4);
  for (let i = 0; i < vertexCount; i++) {
    const nx = normals[i * 3] as number;
    const ny = normals[i * 3 + 1] as number;
    const nz = normals[i * 3 + 2] as number;
    if (!writeNormalPlaneTangent(tangents, i * 4, nx, ny, nz)) {
      tangents[i * 4] = 1;
      tangents[i * 4 + 1] = 0;
      tangents[i * 4 + 2] = 0;
    }
    tangents[i * 4 + 3] = 1;
  }
  return tangents;
}

type SkinWeightStorage = Float32Array | Uint16Array | Uint8Array;

interface RecomputedVertexGeometry {
  readonly position: Float32Array;
  readonly normal: Float32Array;
  readonly uv: Float32Array | undefined;
  readonly uv1: Float32Array | undefined;
  readonly color: Float32Array | undefined;
  readonly skinIndex: Uint16Array | undefined;
  readonly skinWeight: SkinWeightStorage | undefined;
  readonly indices: Uint16Array | Uint32Array | undefined;
  readonly vertexCount: number;
}

function buildTriangleIndexBuffer(
  mesh: MeshAsset,
  vertexCount: number,
  operation: string,
): Result<
  { readonly hasIndices: boolean; readonly indexCount: number; readonly triIdx: Uint32Array },
  AssetError
> {
  const hasIndices = mesh.indices !== undefined;
  const indexCount = hasIndices ? (mesh.indices as Uint16Array | Uint32Array).length : vertexCount;
  if (indexCount < 3 || indexCount % 3 !== 0) {
    return err(
      geometryError('indices', 'triangle count must be positive and divisible by 3', { operation }),
    );
  }
  const triIdx = new Uint32Array(indexCount);
  if (hasIndices) {
    const srcIdx = mesh.indices as Uint16Array | Uint32Array;
    for (let i = 0; i < indexCount; i++) {
      const v = srcIdx[i] as number;
      if (!Number.isInteger(v) || v < 0 || v >= vertexCount) {
        return err(
          geometryError('indices', `index out of range [0, ${vertexCount})`, {
            operation,
            pointIndex: i,
          }),
        );
      }
      triIdx[i] = v;
    }
  } else {
    for (let i = 0; i < indexCount; i++) triIdx[i] = i;
  }
  return ok({ hasIndices, indexCount, triIdx });
}

function validateRecomputeInputs(
  mesh: MeshAsset,
  srcPosition: Float32Array,
  options: RecomputeNormalsOptions,
  operation: string,
): Result<
  {
    readonly creaseAngleRad: number | undefined;
    readonly vertexCount: number;
    readonly hasIndices: boolean;
    readonly indexCount: number;
    readonly triIdx: Uint32Array;
    readonly submeshes: readonly Submesh[];
  },
  AssetError
> {
  const creaseAngleRad = options.creaseAngleRad;
  if (
    creaseAngleRad !== undefined &&
    (!Number.isFinite(creaseAngleRad) || creaseAngleRad < 0 || creaseAngleRad > Math.PI)
  ) {
    return err(
      geometryError('creaseAngleRad', 'must be finite and in [0, Math.PI]', { operation }),
    );
  }
  if (srcPosition.length < 9 || srcPosition.length % 3 !== 0) {
    return err(
      geometryError('mesh', 'mesh must contain finite 3-component triangle positions', {
        operation,
      }),
    );
  }
  const vertexCount = srcPosition.length / 3;
  const submeshes = mesh.submeshes ?? [];
  for (const sm of submeshes) {
    if ((sm.topology ?? 'triangle-list') !== 'triangle-list') {
      return err(
        geometryError('mesh', `${operation} requires triangle-list topology`, { operation }),
      );
    }
  }
  const idxRes = buildTriangleIndexBuffer(mesh, vertexCount, operation);
  if (!idxRes.ok) return idxRes;
  return ok({
    creaseAngleRad,
    vertexCount,
    hasIndices: idxRes.value.hasIndices,
    indexCount: idxRes.value.indexCount,
    triIdx: idxRes.value.triIdx,
    submeshes,
  });
}

function buildPositionWeldIds(
  srcPosition: Float32Array,
  vertexCount: number,
  operation: string,
): Result<{ readonly vertexWeldId: Int32Array; readonly weldCount: number }, AssetError> {
  // Compute position weld keys relative to mesh extent so seam and non-indexed vertices share normals.
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (let i = 0; i < vertexCount; i++) {
    const x = srcPosition[i * 3] as number;
    const y = srcPosition[i * 3 + 1] as number;
    const z = srcPosition[i * 3 + 2] as number;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      return err(
        geometryError('position', 'contains non-finite vertex coordinate', {
          operation,
          pointIndex: i,
        }),
      );
    }
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  const extent = Math.max(maxX - minX, maxY - minY, maxZ - minZ, 1e-6);
  const weldScale = 1e5 / extent;
  const vertexWeldId = new Int32Array(vertexCount);
  const weldMap = new Map<string, number>();
  for (let i = 0; i < vertexCount; i++) {
    const kx = Math.round((srcPosition[i * 3] as number) * weldScale);
    const ky = Math.round((srcPosition[i * 3 + 1] as number) * weldScale);
    const kz = Math.round((srcPosition[i * 3 + 2] as number) * weldScale);
    const key = `${kx},${ky},${kz}`;
    let wid = weldMap.get(key);
    if (wid === undefined) {
      wid = weldMap.size;
      weldMap.set(key, wid);
    }
    vertexWeldId[i] = wid;
  }
  return ok({ vertexWeldId, weldCount: weldMap.size });
}

function computeTriangleNormalsAndAngles(
  srcPosition: Float32Array,
  triIdx: Uint32Array,
  triCount: number,
): { readonly triNormals: Float64Array; readonly cornerAngles: Float64Array } {
  const triNormals = new Float64Array(triCount * 3);
  const cornerAngles = new Float64Array(triCount * 3);
  for (let t = 0; t < triCount; t++) {
    const i0 = triIdx[t * 3] as number;
    const i1 = triIdx[t * 3 + 1] as number;
    const i2 = triIdx[t * 3 + 2] as number;
    const p0x = srcPosition[i0 * 3] as number;
    const p0y = srcPosition[i0 * 3 + 1] as number;
    const p0z = srcPosition[i0 * 3 + 2] as number;
    const p1x = srcPosition[i1 * 3] as number;
    const p1y = srcPosition[i1 * 3 + 1] as number;
    const p1z = srcPosition[i1 * 3 + 2] as number;
    const p2x = srcPosition[i2 * 3] as number;
    const p2y = srcPosition[i2 * 3 + 1] as number;
    const p2z = srcPosition[i2 * 3 + 2] as number;

    const e01x = p1x - p0x,
      e01y = p1y - p0y,
      e01z = p1z - p0z;
    const e02x = p2x - p0x,
      e02y = p2y - p0y,
      e02z = p2z - p0z;
    const e12x = p2x - p1x,
      e12y = p2y - p1y,
      e12z = p2z - p1z;
    const nx = e01y * e02z - e01z * e02y;
    const ny = e01z * e02x - e01x * e02z;
    const nz = e01x * e02y - e01y * e02x;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen <= 1e-12) continue;
    triNormals[t * 3] = nx / nLen;
    triNormals[t * 3 + 1] = ny / nLen;
    triNormals[t * 3 + 2] = nz / nLen;

    const l01 = Math.hypot(e01x, e01y, e01z);
    const l02 = Math.hypot(e02x, e02y, e02z);
    const l12 = Math.hypot(e12x, e12y, e12z);
    if (l01 > 0 && l02 > 0 && l12 > 0) {
      const c0 = Math.max(-1, Math.min(1, (e01x * e02x + e01y * e02y + e01z * e02z) / (l01 * l02)));
      const c1 = Math.max(
        -1,
        Math.min(1, (-e01x * e12x - e01y * e12y - e01z * e12z) / (l01 * l12)),
      );
      const a0 = Math.acos(c0);
      const a1 = Math.acos(c1);
      cornerAngles[t * 3] = a0;
      cornerAngles[t * 3 + 1] = a1;
      cornerAngles[t * 3 + 2] = Math.max(0, Math.PI - a0 - a1);
    }
  }
  return { triNormals, cornerAngles };
}

function computeSmoothWeldedNormals(
  triIdx: Uint32Array,
  triNormals: Float64Array,
  cornerAngles: Float64Array,
  vertexWeldId: Int32Array,
  weldCount: number,
  vertexCount: number,
  srcNormal: Float32Array | undefined,
): Float32Array {
  const accum = new Float64Array(weldCount * 3);
  for (let c = 0; c < triIdx.length; c++) {
    const t = (c / 3) | 0;
    const w = cornerAngles[c] as number;
    if (w <= 0) continue;
    const wid = vertexWeldId[triIdx[c] as number] as number;
    accum[wid * 3] = (accum[wid * 3] as number) + (triNormals[t * 3] as number) * w;
    accum[wid * 3 + 1] = (accum[wid * 3 + 1] as number) + (triNormals[t * 3 + 1] as number) * w;
    accum[wid * 3 + 2] = (accum[wid * 3 + 2] as number) + (triNormals[t * 3 + 2] as number) * w;
  }
  const finalNormal = new Float32Array(vertexCount * 3);
  for (let v = 0; v < vertexCount; v++) {
    const wid = vertexWeldId[v] as number;
    const nx = accum[wid * 3] as number;
    const ny = accum[wid * 3 + 1] as number;
    const nz = accum[wid * 3 + 2] as number;
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-12) {
      finalNormal[v * 3] = nx / len;
      finalNormal[v * 3 + 1] = ny / len;
      finalNormal[v * 3 + 2] = nz / len;
    } else if (srcNormal !== undefined) {
      finalNormal[v * 3] = srcNormal[v * 3] as number;
      finalNormal[v * 3 + 1] = srcNormal[v * 3 + 1] as number;
      finalNormal[v * 3 + 2] = srcNormal[v * 3 + 2] as number;
    } else {
      finalNormal[v * 3] = 0;
      finalNormal[v * 3 + 1] = 1;
      finalNormal[v * 3 + 2] = 0;
    }
  }
  return finalNormal;
}

function computeCornerCreaseNormal(
  origV: number,
  t: number,
  triNormals: Float64Array,
  cornerAngles: Float64Array,
  weldCorners: readonly (readonly number[])[],
  vertexWeldId: Int32Array,
  creaseAngleRad: number,
  cosThreshold: number,
  srcNormal: Float32Array | undefined,
): readonly [number, number, number] {
  const fnx = triNormals[t * 3] as number;
  const fny = triNormals[t * 3 + 1] as number;
  const fnz = triNormals[t * 3 + 2] as number;
  let nx = fnx;
  let ny = fny;
  let nz = fnz;

  if (creaseAngleRad > 0 && Math.hypot(fnx, fny, fnz) > 1e-12) {
    let sx = 0,
      sy = 0,
      sz = 0;
    const group = weldCorners[vertexWeldId[origV] as number] as readonly number[];
    for (let g = 0; g < group.length; g++) {
      const oc = group[g] as number;
      const ot = (oc / 3) | 0;
      const ow = cornerAngles[oc] as number;
      if (ow <= 0) continue;
      const onx = triNormals[ot * 3] as number;
      const ony = triNormals[ot * 3 + 1] as number;
      const onz = triNormals[ot * 3 + 2] as number;
      if (fnx * onx + fny * ony + fnz * onz >= cosThreshold) {
        sx += onx * ow;
        sy += ony * ow;
        sz += onz * ow;
      }
    }
    const slen = Math.hypot(sx, sy, sz);
    if (slen > 1e-12) {
      nx = sx / slen;
      ny = sy / slen;
      nz = sz / slen;
    }
  }

  if (Math.hypot(nx, ny, nz) <= 1e-12) {
    if (srcNormal !== undefined) {
      return [
        srcNormal[origV * 3] as number,
        srcNormal[origV * 3 + 1] as number,
        srcNormal[origV * 3 + 2] as number,
      ];
    }
    return [0, 1, 0];
  }
  return [nx, ny, nz];
}

function computeCreaseCornerNormals(
  triIdx: Uint32Array,
  triNormals: Float64Array,
  cornerAngles: Float64Array,
  vertexWeldId: Int32Array,
  weldCount: number,
  vertexCount: number,
  creaseAngleRad: number,
  srcNormal: Float32Array | undefined,
): {
  readonly cornerNormals: Float32Array;
  readonly seenNormal: Float32Array;
  readonly seenFlag: Uint8Array;
  readonly needsSplit: boolean;
} {
  const indexCount = triIdx.length;
  const weldCorners: number[][] = Array.from({ length: weldCount }, () => []);
  for (let c = 0; c < indexCount; c++) {
    const wid = vertexWeldId[triIdx[c] as number] as number;
    (weldCorners[wid] as number[]).push(c);
  }

  const cosThreshold = Math.cos(creaseAngleRad) - 1e-6;
  const cornerNormals = new Float32Array(indexCount * 3);
  const seenNormal = new Float32Array(vertexCount * 3);
  const seenFlag = new Uint8Array(vertexCount);
  let needsSplit = false;

  for (let c = 0; c < indexCount; c++) {
    const origV = triIdx[c] as number;
    const [nx, ny, nz] = computeCornerCreaseNormal(
      origV,
      (c / 3) | 0,
      triNormals,
      cornerAngles,
      weldCorners,
      vertexWeldId,
      creaseAngleRad,
      cosThreshold,
      srcNormal,
    );
    cornerNormals[c * 3] = nx;
    cornerNormals[c * 3 + 1] = ny;
    cornerNormals[c * 3 + 2] = nz;

    if (seenFlag[origV] === 0) {
      seenFlag[origV] = 1;
      seenNormal[origV * 3] = nx;
      seenNormal[origV * 3 + 1] = ny;
      seenNormal[origV * 3 + 2] = nz;
    } else if (
      nx * (seenNormal[origV * 3] as number) +
        ny * (seenNormal[origV * 3 + 1] as number) +
        nz * (seenNormal[origV * 3 + 2] as number) <
      0.9999
    ) {
      needsSplit = true;
    }
  }
  return { cornerNormals, seenNormal, seenFlag, needsSplit };
}

function gatherUnsplitNormals(
  vertexCount: number,
  seenFlag: Uint8Array,
  seenNormal: Float32Array,
  srcNormal: Float32Array | undefined,
): Float32Array {
  const finalNormal = new Float32Array(vertexCount * 3);
  for (let v = 0; v < vertexCount; v++) {
    if (seenFlag[v] === 1) {
      finalNormal[v * 3] = seenNormal[v * 3] as number;
      finalNormal[v * 3 + 1] = seenNormal[v * 3 + 1] as number;
      finalNormal[v * 3 + 2] = seenNormal[v * 3 + 2] as number;
    } else if (srcNormal !== undefined) {
      finalNormal[v * 3] = srcNormal[v * 3] as number;
      finalNormal[v * 3 + 1] = srcNormal[v * 3 + 1] as number;
      finalNormal[v * 3 + 2] = srcNormal[v * 3 + 2] as number;
    } else {
      finalNormal[v * 3] = 0;
      finalNormal[v * 3 + 1] = 1;
      finalNormal[v * 3 + 2] = 0;
    }
  }
  return finalNormal;
}

function allocateSkinWeightForSplit(
  srcSkinWeight: SkinWeightStorage | undefined,
  vertexCount: number,
): SkinWeightStorage | undefined {
  if (srcSkinWeight instanceof Float32Array) return new Float32Array(vertexCount * 4);
  if (srcSkinWeight instanceof Uint16Array) return new Uint16Array(vertexCount * 4);
  if (srcSkinWeight instanceof Uint8Array) return new Uint8Array(vertexCount * 4);
  return undefined;
}

function copySplitFloatAttribute(
  origForSplit: readonly number[],
  src: Float32Array | undefined,
  stride: 2 | 3 | 4,
): Float32Array | undefined {
  if (src === undefined) return undefined;
  const dst = new Float32Array(origForSplit.length * stride);
  for (let nv = 0; nv < origForSplit.length; nv++) {
    const ov = origForSplit[nv] as number;
    const dstBase = nv * stride;
    const srcBase = ov * stride;
    for (let k = 0; k < stride; k++) {
      dst[dstBase + k] = src[srcBase + k] as number;
    }
  }
  return dst;
}

function copySplitSkinAttributes(
  origForSplit: readonly number[],
  srcSkinIndex: Uint16Array | undefined,
  srcSkinWeight: SkinWeightStorage | undefined,
): {
  readonly skinIndex: Uint16Array | undefined;
  readonly skinWeight: SkinWeightStorage | undefined;
} {
  const count = origForSplit.length;
  const skinIndex = srcSkinIndex !== undefined ? new Uint16Array(count * 4) : undefined;
  const skinWeight = allocateSkinWeightForSplit(srcSkinWeight, count);
  for (let nv = 0; nv < count; nv++) {
    const ov = origForSplit[nv] as number;
    if (skinIndex !== undefined && srcSkinIndex !== undefined) {
      skinIndex[nv * 4] = srcSkinIndex[ov * 4] as number;
      skinIndex[nv * 4 + 1] = srcSkinIndex[ov * 4 + 1] as number;
      skinIndex[nv * 4 + 2] = srcSkinIndex[ov * 4 + 2] as number;
      skinIndex[nv * 4 + 3] = srcSkinIndex[ov * 4 + 3] as number;
    }
    if (skinWeight !== undefined && srcSkinWeight !== undefined) {
      skinWeight[nv * 4] = srcSkinWeight[ov * 4] as number;
      skinWeight[nv * 4 + 1] = srcSkinWeight[ov * 4 + 1] as number;
      skinWeight[nv * 4 + 2] = srcSkinWeight[ov * 4 + 2] as number;
      skinWeight[nv * 4 + 3] = srcSkinWeight[ov * 4 + 3] as number;
    }
  }
  return { skinIndex, skinWeight };
}

function splitCreasedVertices(
  srcPosition: Float32Array,
  triIdx: Uint32Array,
  cornerNormals: Float32Array,
  srcUv: Float32Array | undefined,
  srcUv1: Float32Array | undefined,
  srcColor: Float32Array | undefined,
  srcSkinIndex: Uint16Array | undefined,
  srcSkinWeight: SkinWeightStorage | undefined,
): RecomputedVertexGeometry {
  const indexCount = triIdx.length;
  const splitMap = new Map<string, number>();
  const origForSplit: number[] = [];
  const splitNormalsList: number[] = [];
  const splitIndices = new Uint32Array(indexCount);

  for (let c = 0; c < indexCount; c++) {
    const origV = triIdx[c] as number;
    const nx = cornerNormals[c * 3] as number;
    const ny = cornerNormals[c * 3 + 1] as number;
    const nz = cornerNormals[c * 3 + 2] as number;
    const key = `${origV}:${Math.round(nx * 1e4)},${Math.round(ny * 1e4)},${Math.round(nz * 1e4)}`;
    let newV = splitMap.get(key);
    if (newV === undefined) {
      newV = origForSplit.length;
      splitMap.set(key, newV);
      origForSplit.push(origV);
      splitNormalsList.push(nx, ny, nz);
    }
    splitIndices[c] = newV;
  }

  const position = copySplitFloatAttribute(origForSplit, srcPosition, 3) as Float32Array;
  const uv = copySplitFloatAttribute(origForSplit, srcUv, 2);
  const uv1 = copySplitFloatAttribute(origForSplit, srcUv1, 2);
  const color = copySplitFloatAttribute(origForSplit, srcColor, 4);
  const { skinIndex, skinWeight } = copySplitSkinAttributes(
    origForSplit,
    srcSkinIndex,
    srcSkinWeight,
  );

  return {
    position,
    normal: new Float32Array(splitNormalsList),
    uv,
    uv1,
    color,
    skinIndex,
    skinWeight,
    indices: splitIndices,
    vertexCount: origForSplit.length,
  };
}

function computeFinalTangents(
  mesh: MeshAsset,
  position: Float32Array,
  normal: Float32Array,
  uv: Float32Array | undefined,
  indices: Uint16Array | Uint32Array | undefined,
  vertexCount: number,
): Float32Array | undefined {
  if (uv !== undefined) {
    const tanRes = computeTangentVec4(position, normal, uv, indices);
    return tanRes.ok ? tanRes.value : computeFallbackTangents(normal, vertexCount);
  }
  if (mesh.attributes.tangent !== undefined) {
    return computeFallbackTangents(normal, vertexCount);
  }
  return undefined;
}

function extractSkinWeightStorage(mesh: MeshAsset): SkinWeightStorage | undefined {
  const storage = copyMeshAttributeStorage(mesh, 'skinWeight');
  if (
    storage instanceof Float32Array ||
    storage instanceof Uint8Array ||
    storage instanceof Uint16Array
  ) {
    return storage;
  }
  return undefined;
}

function resolveRecomputedGeometry(
  mesh: MeshAsset,
  srcPosition: Float32Array,
  hasIndices: boolean,
  triIdx: Uint32Array,
  triNormals: Float64Array,
  cornerAngles: Float64Array,
  vertexWeldId: Int32Array,
  weldCount: number,
  vertexCount: number,
  creaseAngleRad: number | undefined,
): RecomputedVertexGeometry {
  const srcNormal = copyMeshAttribute(mesh, 'normal');
  const srcUv = copyMeshAttribute(mesh, 'uv');
  const srcUv1 = copyMeshAttribute(mesh, 'uv1');
  const srcColor = copyMeshAttribute(mesh, 'color');
  const rawSkinIndex = copyMeshAttributeStorage(mesh, 'skinIndex');
  const srcSkinIndex = rawSkinIndex instanceof Uint16Array ? rawSkinIndex : undefined;
  const srcSkinWeight = extractSkinWeightStorage(mesh);
  const clonedIndices: Uint16Array | Uint32Array | undefined = hasIndices
    ? mesh.indices instanceof Uint16Array
      ? new Uint16Array(mesh.indices)
      : new Uint32Array(mesh.indices as Uint32Array)
    : undefined;

  if (creaseAngleRad === undefined) {
    return {
      position: srcPosition,
      normal: computeSmoothWeldedNormals(
        triIdx,
        triNormals,
        cornerAngles,
        vertexWeldId,
        weldCount,
        vertexCount,
        srcNormal,
      ),
      uv: srcUv,
      uv1: srcUv1,
      color: srcColor,
      skinIndex: srcSkinIndex,
      skinWeight: srcSkinWeight,
      indices: clonedIndices,
      vertexCount,
    };
  }

  const crease = computeCreaseCornerNormals(
    triIdx,
    triNormals,
    cornerAngles,
    vertexWeldId,
    weldCount,
    vertexCount,
    creaseAngleRad,
    srcNormal,
  );
  if (!crease.needsSplit) {
    return {
      position: srcPosition,
      normal: gatherUnsplitNormals(vertexCount, crease.seenFlag, crease.seenNormal, srcNormal),
      uv: srcUv,
      uv1: srcUv1,
      color: srcColor,
      skinIndex: srcSkinIndex,
      skinWeight: srcSkinWeight,
      indices: clonedIndices,
      vertexCount,
    };
  }
  return splitCreasedVertices(
    srcPosition,
    triIdx,
    crease.cornerNormals,
    srcUv,
    srcUv1,
    srcColor,
    srcSkinIndex,
    srcSkinWeight,
  );
}

function finalizeRecomputedNormals(
  mesh: MeshAsset,
  srcPosition: Float32Array,
  options: RecomputeNormalsOptions,
  operation: string,
): Result<MeshAsset, AssetError> {
  const valid = validateRecomputeInputs(mesh, srcPosition, options, operation);
  if (!valid.ok) return valid;
  const { creaseAngleRad, vertexCount, hasIndices, indexCount, triIdx, submeshes } = valid.value;

  const weldRes = buildPositionWeldIds(srcPosition, vertexCount, operation);
  if (!weldRes.ok) return weldRes;
  const { vertexWeldId, weldCount } = weldRes.value;

  const { triNormals, cornerAngles } = computeTriangleNormalsAndAngles(
    srcPosition,
    triIdx,
    indexCount / 3,
  );

  const geom = resolveRecomputedGeometry(
    mesh,
    srcPosition,
    hasIndices,
    triIdx,
    triNormals,
    cornerAngles,
    vertexWeldId,
    weldCount,
    vertexCount,
    creaseAngleRad,
  );

  const finalTangent = computeFinalTangents(
    mesh,
    geom.position,
    geom.normal,
    geom.uv,
    geom.indices,
    geom.vertexCount,
  );

  const attributes: VertexAttributeMap = {
    position: geom.position,
    normal: geom.normal,
    ...(geom.uv !== undefined ? { uv: geom.uv } : {}),
    ...(finalTangent !== undefined ? { tangent: finalTangent } : {}),
    ...(geom.color !== undefined ? { color: geom.color } : {}),
    ...(geom.uv1 !== undefined ? { uv1: geom.uv1 } : {}),
    ...(geom.skinIndex !== undefined ? { skinIndex: geom.skinIndex } : {}),
    ...(geom.skinWeight !== undefined ? { skinWeight: geom.skinWeight } : {}),
  };

  const packed = packInterleavedVertexAttributes(attributes, geom.vertexCount);
  if (!packed.ok) return packed;

  const finalSubmeshes: Submesh[] =
    submeshes.length > 0
      ? submeshes.map((sm) => ({ ...sm, vertexCount: geom.vertexCount }))
      : [
          {
            indexOffset: 0,
            indexCount,
            vertexCount: geom.vertexCount,
            topology: 'triangle-list',
            materialSlot: 0,
          },
        ];

  return ok({
    kind: 'mesh',
    vertices: packed.value.vertices,
    ...(geom.indices !== undefined ? { indices: geom.indices } : {}),
    attributes,
    submeshes: finalSubmeshes,
    materialSlots: mesh.materialSlots.map((slot) => ({ ...slot })),
    aabb: box3.fromPositions(box3.create(), geom.position),
  });
}

/**
 * Recompute smooth angle-weighted (or crease-angle-preserving) vertex normals,
 * tangents, and local AABB for a triangle `MeshAsset`. Never mutates `mesh`.
 */
export function recomputeNormals(
  mesh: MeshAsset,
  options: RecomputeNormalsOptions = {},
): Result<MeshAsset, AssetError> {
  const srcPosition = copyMeshAttribute(mesh, 'position');
  if (srcPosition === undefined) {
    return err(
      geometryError('mesh', 'mesh must contain finite 3-component positions', {
        operation: 'recomputeNormals',
      }),
    );
  }
  return finalizeRecomputedNormals(mesh, srcPosition, options, 'recomputeNormals');
}

/**
 * Displace every vertex of a `MeshAsset` using a pure callback `fn(position, normal, uv, vertexIndex)`
 * (returning a new `[x, y, z]` or mutating `position` in place), then automatically recompute
 * smooth or crease-preserving normals, tangents, and AABB. Never mutates `mesh`.
 */
export function displaceGeometry(
  mesh: MeshAsset,
  fn: DisplaceVertexFn,
  options: DisplaceGeometryOptions = {},
): Result<MeshAsset, AssetError> {
  const srcPosition = copyMeshAttribute(mesh, 'position');
  if (srcPosition === undefined || srcPosition.length < 9 || srcPosition.length % 3 !== 0) {
    return err(
      geometryError('mesh', 'mesh must contain finite 3-component positions', {
        operation: 'displaceGeometry',
      }),
    );
  }
  const vertexCount = srcPosition.length / 3;
  const srcNormal = copyMeshAttribute(mesh, 'normal');
  const srcUv = copyMeshAttribute(mesh, 'uv');

  const displaced = new Float32Array(srcPosition.length);
  for (let i = 0; i < vertexCount; i++) {
    const pos: [number, number, number] = [
      srcPosition[i * 3] as number,
      srcPosition[i * 3 + 1] as number,
      srcPosition[i * 3 + 2] as number,
    ];
    const norm: readonly [number, number, number] =
      srcNormal !== undefined
        ? [
            srcNormal[i * 3] as number,
            srcNormal[i * 3 + 1] as number,
            srcNormal[i * 3 + 2] as number,
          ]
        : [0, 1, 0];
    const uv: readonly [number, number] =
      srcUv !== undefined ? [srcUv[i * 2] as number, srcUv[i * 2 + 1] as number] : [0, 0];

    const returned = fn(pos, norm, uv, i);
    const out = returned ?? pos;
    const x = out[0];
    const y = out[1];
    const z = out[2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      return err(
        geometryError('position', 'displacement callback returned non-finite coordinates', {
          operation: 'displaceGeometry',
          pointIndex: i,
        }),
      );
    }
    displaced[i * 3] = x;
    displaced[i * 3 + 1] = y;
    displaced[i * 3 + 2] = z;
  }

  return finalizeRecomputedNormals(mesh, displaced, options, 'displaceGeometry');
}

function validateBoxFaceRects(faceRects: BoxFaceUvRects): Result<void, AssetError> {
  for (const [face, rect] of Object.entries(faceRects)) {
    if (!VALID_BOX_FACES.has(face)) {
      return err(
        geometryError('faceRects', `unknown box face key '${face}'`, {
          operation: 'remapBoxFaceUvs',
        }),
      );
    }
    if (rect === undefined) continue;
    if (
      rect.length !== 4 ||
      !Number.isFinite(rect[0]) ||
      !Number.isFinite(rect[1]) ||
      !Number.isFinite(rect[2]) ||
      !Number.isFinite(rect[3]) ||
      rect[0] === rect[2] ||
      rect[1] === rect[3]
    ) {
      return err(
        geometryError(
          `faceRects['${face}']`,
          'rect must be 4 finite numbers [u0, v0, u1, v1] with u0 !== u1 and v0 !== v1',
          { operation: 'remapBoxFaceUvs' },
        ),
      );
    }
  }
  return ok(undefined);
}

function dominantBoxFace(nx: number, ny: number, nz: number): BoxFaceKey {
  const ax = Math.abs(nx);
  const ay = Math.abs(ny);
  const az = Math.abs(nz);
  if (ax >= ay && ax >= az) {
    return nx >= 0 ? '+x' : '-x';
  }
  if (ay >= ax && ay >= az) {
    return ny >= 0 ? '+y' : '-y';
  }
  return nz >= 0 ? '+z' : '-z';
}

function remapVertexUvs(
  normal: Float32Array,
  srcUv: Float32Array,
  vertexCount: number,
  faceRects: BoxFaceUvRects,
): Float32Array {
  const uv = new Float32Array(srcUv.length);
  for (let i = 0; i < vertexCount; i++) {
    const face = dominantBoxFace(
      normal[i * 3] as number,
      normal[i * 3 + 1] as number,
      normal[i * 3 + 2] as number,
    );
    const oldU = srcUv[i * 2] as number;
    const oldV = srcUv[i * 2 + 1] as number;
    const rect = faceRects[face];
    if (rect !== undefined) {
      uv[i * 2] = rect[0] + oldU * (rect[2] - rect[0]);
      uv[i * 2 + 1] = rect[1] + oldV * (rect[3] - rect[1]);
    } else {
      uv[i * 2] = oldU;
      uv[i * 2 + 1] = oldV;
    }
  }
  return uv;
}

/**
 * Remap per-face UVs on a box-like `MeshAsset` (`'+x' | '-x' | '+y' | '-y' | '+z' | '-z'`)
 * to `[u0, v0, u1, v1]` atlas sub-rectangles based on each vertex's dominant normal axis.
 * Recomputes tangents to preserve handedness and never mutates `mesh`.
 */
export function remapBoxFaceUvs(
  mesh: MeshAsset,
  faceRects: BoxFaceUvRects,
): Result<MeshAsset, AssetError> {
  const rectCheck = validateBoxFaceRects(faceRects);
  if (!rectCheck.ok) return rectCheck;

  const position = copyMeshAttribute(mesh, 'position');
  const normal = copyMeshAttribute(mesh, 'normal');
  const srcUv = copyMeshAttribute(mesh, 'uv');
  if (position === undefined || normal === undefined || srcUv === undefined) {
    return err(
      geometryError('mesh', 'mesh must contain position, normal, and uv attributes', {
        operation: 'remapBoxFaceUvs',
      }),
    );
  }
  const vertexCount = position.length / 3;
  const uv = remapVertexUvs(normal, srcUv, vertexCount, faceRects);

  const tangentRes = computeTangentVec4(position, normal, uv, mesh.indices);
  if (!tangentRes.ok) return tangentRes;

  const attributes: VertexAttributeMap = {
    position,
    normal,
    uv,
    tangent: tangentRes.value,
  };
  copyOptionalMeshAttributes(mesh, attributes);

  const packed = packInterleavedVertexAttributes(attributes, vertexCount);
  if (!packed.ok) return packed;

  const indices = copyAndReflectIndices(mesh, vertexCount, false);
  return ok({
    kind: 'mesh',
    vertices: packed.value.vertices,
    ...(indices !== undefined ? { indices } : {}),
    attributes,
    submeshes: mesh.submeshes.map((sm) => ({ ...sm })),
    materialSlots: mesh.materialSlots.map((slot) => ({ ...slot })),
    aabb: box3.fromPositions(box3.create(), position),
  });
}
