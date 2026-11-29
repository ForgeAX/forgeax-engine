import type { EntityHandle } from '@forgeax/engine-ecs';
import { mat4, quat, vec3 } from '@forgeax/engine-math';
import type {
  DerivedPhysicsSourceTransform,
  DerivedShapeInput,
  PhysicsQuaternion,
  PhysicsVector,
} from '@forgeax/engine-physics';

export interface SourceOwnedTypeRejection {
  readonly entity: EntityHandle;
  readonly candidateId: string;
  readonly revision: number;
  readonly requestedType: number;
}
export function projectSourceOwnedShape(
  shape: DerivedShapeInput,
  transform: DerivedPhysicsSourceTransform,
): DerivedShapeInput {
  const pose = sourceNativePose(transform);
  const origin = shape.origin ?? [0, 0, 0];
  const rotation = shape.rotation ?? [0, 0, 0, 1];
  const inverseRotation: PhysicsQuaternion = [
    -pose.rotation[0],
    -pose.rotation[1],
    -pose.rotation[2],
    pose.rotation[3],
  ];
  const matrix = transform.sceneMatrix;
  const point: [number, number, number] = [0, 0, 0];
  const projectVertices = (vertices: Float32Array): Float32Array => {
    const output = new Float32Array(vertices.length - (vertices.length % 3));
    for (let offset = 0; offset < output.length; offset += 3) {
      rotateSourceVector(
        point,
        rotation,
        sourceGeometryNumber(vertices[offset]),
        sourceGeometryNumber(vertices[offset + 1]),
        sourceGeometryNumber(vertices[offset + 2]),
      );
      const x = origin[0] + point[0];
      const y = origin[1] + point[1];
      const z = origin[2] + point[2];
      rotateSourceVector(
        point,
        inverseRotation,
        sourceGeometryNumber(matrix[0]) * x +
          sourceGeometryNumber(matrix[4]) * y +
          sourceGeometryNumber(matrix[8]) * z +
          sourceGeometryNumber(matrix[12]) -
          pose.position[0],
        sourceGeometryNumber(matrix[1]) * x +
          sourceGeometryNumber(matrix[5]) * y +
          sourceGeometryNumber(matrix[9]) * z +
          sourceGeometryNumber(matrix[13]) -
          pose.position[1],
        sourceGeometryNumber(matrix[2]) * x +
          sourceGeometryNumber(matrix[6]) * y +
          sourceGeometryNumber(matrix[10]) * z +
          sourceGeometryNumber(matrix[14]) -
          pose.position[2],
      );
      output[offset] = point[0];
      output[offset + 1] = point[1];
      output[offset + 2] = point[2];
    }
    return output;
  };
  if (shape.kind === 'convex-compound')
    return {
      ...shape,
      origin: [0, 0, 0],
      rotation: [0, 0, 0, 1],
      pieces: shape.pieces.map(projectVertices),
    };
  if (shape.kind === 'trimesh') {
    const indices = new Uint32Array(shape.indices);
    if (sourceMatrixDeterminant(transform.sceneMatrix) < 0)
      for (let index = 0; index < indices.length; index += 3) {
        const second = sourceGeometryNumber(indices[index + 1]);
        indices[index + 1] = sourceGeometryNumber(indices[index + 2]);
        indices[index + 2] = second;
      }
    return {
      ...shape,
      origin: [0, 0, 0],
      rotation: [0, 0, 0, 1],
      vertices: projectVertices(shape.vertices),
      indices,
    };
  }
  throw new Error(`Source-owned affine transform cannot project ${shape.kind} geometry`);
}

function rotateSourceVector(
  out: [number, number, number],
  rotation: PhysicsQuaternion,
  x: number,
  y: number,
  z: number,
): void {
  const qx = rotation[0],
    qy = rotation[1],
    qz = rotation[2],
    qw = rotation[3];
  const tx = 2 * (qy * z - qz * y);
  const ty = 2 * (qz * x - qx * z);
  const tz = 2 * (qx * y - qy * x);
  out[0] = x + qw * tx + qy * tz - qz * ty;
  out[1] = y + qw * ty + qz * tx - qx * tz;
  out[2] = z + qw * tz + qx * ty - qy * tx;
}

function sourceMatrixDeterminant(matrix: readonly number[]): number {
  return (
    sourceGeometryNumber(matrix[0]) *
      (sourceGeometryNumber(matrix[5]) * sourceGeometryNumber(matrix[10]) -
        sourceGeometryNumber(matrix[9]) * sourceGeometryNumber(matrix[6])) -
    sourceGeometryNumber(matrix[4]) *
      (sourceGeometryNumber(matrix[1]) * sourceGeometryNumber(matrix[10]) -
        sourceGeometryNumber(matrix[9]) * sourceGeometryNumber(matrix[2])) +
    sourceGeometryNumber(matrix[8]) *
      (sourceGeometryNumber(matrix[1]) * sourceGeometryNumber(matrix[6]) -
        sourceGeometryNumber(matrix[5]) * sourceGeometryNumber(matrix[2]))
  );
}

export function sourceNativePose(transform: DerivedPhysicsSourceTransform): {
  readonly position: PhysicsVector;
  readonly rotation: PhysicsQuaternion;
  readonly scale: PhysicsVector;
} {
  const position = vec3.create();
  const rotation = quat.create();
  const scale = vec3.create();
  const shear = vec3.create();
  if (!mat4.decomposeAffine(position, rotation, scale, shear, transform.sceneMatrix))
    throw new Error('validated source-owned Scene matrix no longer has an invertible affine pose');
  return {
    position: [
      sourceGeometryNumber(position[0]),
      sourceGeometryNumber(position[1]),
      sourceGeometryNumber(position[2]),
    ],
    rotation: [
      sourceGeometryNumber(rotation[0]),
      sourceGeometryNumber(rotation[1]),
      sourceGeometryNumber(rotation[2]),
      sourceGeometryNumber(rotation[3]),
    ],
    scale: [
      sourceGeometryNumber(scale[0]),
      sourceGeometryNumber(scale[1]),
      sourceGeometryNumber(scale[2]),
    ],
  };
}

function sourceGeometryNumber(value: number | undefined): number {
  if (value === undefined)
    throw new Error('Validated native source geometry has a missing coordinate');
  return value;
}
