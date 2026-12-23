import type { EntityHandle } from '@forgeax/engine-ecs';
import { mat4, quat, vec3 } from '@forgeax/engine-math';
import type {
  DerivedPhysicsSourceTransform,
  DerivedShapeInput,
  PhysicsQuaternion,
  PhysicsVector,
} from '@forgeax/engine-physics';
import type { ColliderDesc, RigidBody, Shape, World } from '../pkg/rapier.mjs';
import type {
  DerivedBodyRecord,
  DerivedCandidateRecord,
  DerivedShapeRecord,
} from './derived-candidate-records.js';
import { derivedShapeHandles } from './derived-candidate-records.js';
import { rotateVecByQuat, toRapierQuat, toRapierVec3 } from './physics-entity-records.js';
import { spatialCompoundGroups } from './spatial-compound-groups.js';
import { voxelRegionDelta } from './voxel-region-delta.js';
import type { Rapier3DModule } from './wasm-loader.js';

const boxTriangles = [
  0, 4, 6, 6, 2, 0, 1, 3, 7, 7, 5, 1, 0, 1, 5, 5, 4, 0, 2, 6, 7, 7, 3, 2, 0, 2, 3, 3, 1, 0, 4, 5, 7,
  7, 6, 4,
] as const;
type CartesianBox = { center: number[]; half: number[] } | { indices: Uint32Array };

function sameArray(x: ArrayLike<number> | undefined, y: ArrayLike<number> | undefined): boolean {
  if (x === undefined || y === undefined) return x === y;
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

function sameShapeGeometry(a: DerivedShapeInput, b: DerivedShapeInput): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'cuboid':
      return sameArray(a.halfExtents, (b as typeof a).halfExtents);
    case 'sphere':
      return a.radius === (b as typeof a).radius;
    case 'capsule':
    case 'cylinder':
      return a.radius === (b as typeof a).radius && a.halfHeight === (b as typeof a).halfHeight;
    case 'voxels':
      return (
        sameArray(a.voxelSize, (b as typeof a).voxelSize) &&
        sameArray(a.regions, (b as typeof a).regions)
      );
    case 'heightfield': {
      const o = b as typeof a;
      return (
        a.rows === o.rows &&
        a.columns === o.columns &&
        sameArray(a.scale, o.scale) &&
        sameArray(a.heights, o.heights)
      );
    }
    case 'trimesh': {
      const o = b as typeof a;
      return sameArray(a.vertices, o.vertices) && sameArray(a.indices, o.indices);
    }
    case 'convex-compound': {
      const o = b as typeof a;
      return (
        a.nativeLayout === o.nativeLayout &&
        a.pieces.length === o.pieces.length &&
        a.pieces.every((piece, i) => sameArray(piece, o.pieces[i]))
      );
    }
  }
}

/** Compare detached normalized inputs before borrowing an existing collider.
 * Producer revisions alone cannot authorize reuse of mutable caller geometry. */
function sameDerivedCollider(a: DerivedShapeInput, b: DerivedShapeInput): boolean {
  return (
    a.id === b.id &&
    sameArray(a.origin, b.origin) &&
    sameArray(a.rotation, b.rotation) &&
    a.friction === b.friction &&
    a.restitution === b.restitution &&
    a.density === b.density &&
    a.isSensor === b.isSensor &&
    a.collisionGroups === b.collisionGroups &&
    a.solverGroups === b.solverGroups &&
    sameShapeGeometry(a, b)
  );
}

const makeShapeRecord = (
  input: DerivedShapeInput,
  colliderHandle: number,
  colliderHandles?: readonly number[],
): DerivedShapeRecord => ({
  input: input as DerivedShapeRecord['input'],
  colliderHandle,
  ...(colliderHandles === undefined ? {} : { colliderHandles }),
});

/** Borrow equal committed shapes; only new disabled colliders belong to the
 * candidate's cancellation path. No committed native state changes here. */
export function stageDerivedColliders(
  inputs: readonly DerivedShapeInput[],
  owner: DerivedBodyRecord | undefined,
  create: (
    shape: DerivedShapeInput,
    previous?: DerivedShapeRecord,
  ) => { readonly handle: number; readonly colliderHandles?: readonly number[] },
  current: (handle: number) => boolean,
  remove: (handle: number) => void,
): Pick<DerivedCandidateRecord, 'nativeColliders' | 'sharedGeometry' | 'stagedShapes'> {
  const previous = new Map(owner?.shapes.map((shape) => [shape.input.id, shape]));
  const nativeColliders: { handle: number }[] = [],
    shapes: DerivedShapeRecord[] = [];
  let shared = false;
  try {
    for (const input of inputs) {
      const old = previous.get(input.id);
      const oldCurrent = old !== undefined && derivedShapeHandles(old).every(current);
      if (oldCurrent && sameDerivedCollider(old.input, input)) {
        shapes.push(makeShapeRecord(input, old.colliderHandle, old.colliderHandles));
        shared = true;
      } else {
        const created = create(input, oldCurrent ? old : undefined);
        for (const handle of created.colliderHandles ?? [created.handle])
          nativeColliders.push({ handle });
        shapes.push(makeShapeRecord(input, created.handle, created.colliderHandles));
      }
    }
    return {
      nativeColliders,
      stagedShapes: shapes,
      ...(shared && owner !== undefined ? { sharedGeometry: { owner, shapes } } : {}),
    };
  } catch (error) {
    for (const collider of nativeColliders) remove(collider.handle);
    throw error;
  }
}

/** Native copies retain the committed source until ordinary candidate admission.
 * Only bounded edits use this route; large changes keep complete construction. */
export function createDerivedCollider(
  RAPIER: Rapier3DModule,
  world: World,
  body: RigidBody,
  shape: DerivedShapeInput,
  previous?: DerivedShapeRecord,
) {
  const desc = createDerivedColliderDesc(RAPIER, shape);
  if (shape.kind === 'voxels' && previous?.input.kind === 'voxels') {
    const source = world.getCollider(previous.colliderHandle);
    const delta = source && voxelRegionDelta(previous.input, shape);
    if (delta)
      return world.createColliderFromVoxelEdits(desc, source, delta.removed, delta.added, body);
  }
  const collider = world.createCollider(desc, body);
  // The native collider and our normalized input own geometry and recovery.
  // Rapier can reconstruct its optional JS shape on a later public read.
  collider.clearShapeCache();
  return collider;
}

// These intrinsics are shared by the whole batch, including sandboxed callers.
const { min: lower, max: upper, fround, abs } = Math;
const { isFinite: finiteCoordinate } = Number;

/** Recognize complete boxes only, without snapping or expanding any input corner. */
function cartesianBox(vertices: Float32Array): CartesianBox | undefined {
  if (vertices.length !== 24) return undefined;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < vertices.length; i++) {
    const value = vertices[i] as number;
    if (!finiteCoordinate(value)) return undefined;
    const axis = i % 3;
    min[axis] = lower(min[axis] as number, value);
    max[axis] = upper(max[axis] as number, value);
  }
  let corners = 0;
  // Eight three-bit vertex indices fit in a 24-bit table. Preserve the
  // permutation during validation in case a polyhedron is needed.
  let byCorner = 0;
  for (let i = 0; i < vertices.length; i += 3) {
    let corner = 0;
    for (let axis = 0; axis < 3; axis++) {
      const value = vertices[i + axis];
      if (value === max[axis]) corner |= 1 << axis;
      else if (value !== min[axis]) return undefined;
    }
    corners |= 1 << corner;
    byCorner |= (i / 3) << (corner * 3);
  }
  if (corners !== 255) return undefined;
  const center = min.map((value, axis) => value / 2 + (max[axis] as number) / 2);
  const half = min.map((value, axis) => (max[axis] as number) / 2 - value / 2);
  // Rapier stores primitive dimensions and offsets as f32. Some f32 endpoint
  // pairs cannot be represented exactly by a center/half pair; retain their points.
  for (let axis = 0; axis < 3; axis++) {
    const c = center[axis] as number,
      h = half[axis] as number;
    if (
      h <= 0 ||
      fround(c) !== c ||
      fround(h) !== h ||
      c - h !== min[axis] ||
      c + h !== max[axis]
    ) {
      // Keep the original hull's numerical treatment of ill-conditioned boxes.
      // This limits only the fast path; primitive eligibility is unchanged.
      const spans = half.map((value) => value * 2);
      const smallest = lower(...spans),
        largest = upper(...spans);
      if (
        smallest < largest * 1e-4 ||
        upper(...min.map(abs), ...max.map(abs)) > smallest * 65536 ||
        fround(smallest ** 3) === 0 ||
        !finiteCoordinate(fround(largest ** 3))
      )
        return undefined;
      // All eight distinct Cartesian corners already proved convexity above.
      // Keep their exact f32 coordinates when center/half cannot represent them:
      // the supplied outward surface avoids rebuilding the same convex hull.
      const indices = new Uint32Array(boxTriangles.length);
      for (let t = 0; t < boxTriangles.length; t++) {
        indices[t] = (byCorner >>> ((boxTriangles[t] as number) * 3)) & 7;
      }
      return { indices };
    }
  }
  return { center, half };
}

function configureDerivedCollider(
  RAPIER: Rapier3DModule,
  geometry: ColliderDesc,
  shape: DerivedShapeInput,
): ColliderDesc {
  const desc = geometry
    .setTranslation(shape.origin?.[0] ?? 0, shape.origin?.[1] ?? 0, shape.origin?.[2] ?? 0)
    .setRotation(toRapierQuat(shape.rotation ?? [0, 0, 0, 1]))
    .setFriction(shape.friction ?? 0.5)
    .setRestitution(shape.restitution ?? 0)
    // Disabled colliders still contribute native mass. Staging must be
    // massless; admission assigns density only to its committed shape set.
    .setDensity(0)
    .setCollisionGroups(shape.collisionGroups ?? 0xffffffff)
    .setSolverGroups(shape.solverGroups ?? 0xffffffff)
    .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS)
    .setActiveCollisionTypes(RAPIER.ActiveCollisionTypes.ALL)
    .setEnabled(false);
  if (shape.isSensor === true) desc.setSensor(true);
  return desc;
}

/** Native descriptors consume ordinary geometry; producers own decomposition. */
export function createDerivedColliderDesc(
  RAPIER: Rapier3DModule,
  shape: DerivedShapeInput,
): ColliderDesc {
  let geometry: ColliderDesc;
  if (shape.kind === 'cuboid') {
    geometry = RAPIER.ColliderDesc.cuboid(...shape.halfExtents);
  } else if (shape.kind === 'sphere') {
    geometry = RAPIER.ColliderDesc.ball(shape.radius);
  } else if (shape.kind === 'capsule') {
    geometry = RAPIER.ColliderDesc.capsule(shape.halfHeight, shape.radius);
  } else if (shape.kind === 'cylinder') {
    geometry = RAPIER.ColliderDesc.cylinder(shape.halfHeight, shape.radius);
  } else if (shape.kind === 'voxels') {
    geometry = RAPIER.ColliderDesc.voxelRegions(shape.regions, toRapierVec3(shape.voxelSize));
  } else if (shape.kind === 'heightfield') {
    geometry = RAPIER.ColliderDesc.heightfield(
      shape.rows,
      shape.columns,
      new Float32Array(shape.heights),
      toRapierVec3(shape.scale),
    );
  } else if (shape.kind === 'trimesh') {
    const desc = RAPIER.ColliderDesc.trimesh(
      shape.vertices,
      shape.indices,
      RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES,
    );
    if (desc === null) throw new Error('Rapier rejected the static trimesh');
    geometry = desc;
  } else {
    const positions: { x: number; y: number; z: number }[] = [];
    const parts: Shape[] = shape.pieces.map((vertices) => {
      const box = cartesianBox(vertices);
      const primitive = box !== undefined && 'center' in box ? box : undefined;
      positions.push(primitive ? toRapierVec3(primitive.center) : { x: 0, y: 0, z: 0 });
      return primitive
        ? new RAPIER.Cuboid(primitive.half[0], primitive.half[1], primitive.half[2])
        : new RAPIER.ConvexPolyhedron(
            vertices,
            box !== undefined && 'indices' in box ? box.indices : undefined,
          );
    });
    // Keep primitive recentering inside the shape. Moving the collider frame
    // changes an empty body's native COM even while density is zero/disabled.
    const centered =
      parts.length === 1 && positions[0]?.x === 0 && positions[0]?.y === 0 && positions[0]?.z === 0;
    geometry = centered
      ? new RAPIER.ColliderDesc(parts[0])
      : RAPIER.ColliderDesc.compound(
          parts,
          positions,
          parts.map(() => ({ x: 0, y: 0, z: 0, w: 1 })),
        );
  }
  return configureDerivedCollider(RAPIER, geometry, shape);
}

/** Build the complete disabled roster before returning it to the transaction owner.
 * An exception removes every newly allocated group; the previous publication is untouched. */
export function createDerivedColliderGroup(
  RAPIER: Rapier3DModule,
  world: World,
  body: RigidBody,
  shape: DerivedShapeInput,
  previous: DerivedShapeRecord | undefined,
  allowGroups: boolean,
) {
  const groups =
    allowGroups && shape.kind === 'convex-compound' && shape.nativeLayout === 'spatial-groups-16'
      ? spatialCompoundGroups(shape.pieces)
      : undefined;
  if (groups === undefined)
    return { colliders: [createDerivedCollider(RAPIER, world, body, shape, previous)] };
  const colliders: ReturnType<typeof createDerivedCollider>[] = [];
  try {
    for (const pieces of groups)
      colliders.push(
        createDerivedCollider(RAPIER, world, body, { ...shape, kind: 'convex-compound', pieces }),
      );
    return { colliders };
  } catch (error) {
    for (const collider of colliders) world.removeCollider(collider, false);
    throw error;
  }
}

export interface SourceOwnedTypeRejection {
  readonly entity: EntityHandle;
  readonly candidateId: string;
  readonly revision: number;
  readonly requestedType: number;
}

function sourceGeometryNumber(value: number | undefined): number {
  if (value === undefined)
    throw new Error('Validated native source geometry has a missing coordinate');
  return value;
}

export function sourceNativePose(transform: DerivedPhysicsSourceTransform): {
  readonly position: PhysicsVector;
  readonly rotation: PhysicsQuaternion;
  readonly scale: PhysicsVector;
} {
  const p = vec3.create(),
    r = quat.create(),
    s = vec3.create();
  if (!mat4.decomposeAffine(p, r, s, vec3.create(), transform.sceneMatrix))
    throw new Error('validated source-owned Scene matrix no longer has an invertible affine pose');
  return {
    position: [p[0] as number, p[1] as number, p[2] as number],
    rotation: [r[0] as number, r[1] as number, r[2] as number, r[3] as number],
    scale: [s[0] as number, s[1] as number, s[2] as number],
  };
}

export function projectSourceOwnedShape(
  shape: DerivedShapeInput,
  transform: DerivedPhysicsSourceTransform,
): DerivedShapeInput {
  const pose = sourceNativePose(transform);
  const origin = shape.origin ?? [0, 0, 0];
  const [rx, ry, rz, rw] = shape.rotation ?? [0, 0, 0, 1];
  const [px, py, pz] = pose.position;
  const [ix, iy, iz, iw] = [
    -pose.rotation[0],
    -pose.rotation[1],
    -pose.rotation[2],
    pose.rotation[3],
  ];
  const m = transform.sceneMatrix.map(sourceGeometryNumber);
  const point: [number, number, number] = [0, 0, 0];
  const projectVertices = (vertices: Float32Array): Float32Array => {
    const output = new Float32Array(vertices.length - (vertices.length % 3));
    for (let offset = 0; offset < output.length; offset += 3) {
      rotateVecByQuat(
        point,
        rx,
        ry,
        rz,
        rw,
        sourceGeometryNumber(vertices[offset]),
        sourceGeometryNumber(vertices[offset + 1]),
        sourceGeometryNumber(vertices[offset + 2]),
      );
      const x = origin[0] + point[0],
        y = origin[1] + point[1],
        z = origin[2] + point[2];
      rotateVecByQuat(
        point,
        ix,
        iy,
        iz,
        iw,
        (m[0] as number) * x + (m[4] as number) * y + (m[8] as number) * z + (m[12] as number) - px,
        (m[1] as number) * x + (m[5] as number) * y + (m[9] as number) * z + (m[13] as number) - py,
        (m[2] as number) * x +
          (m[6] as number) * y +
          (m[10] as number) * z +
          (m[14] as number) -
          pz,
      );
      output[offset] = point[0];
      output[offset + 1] = point[1];
      output[offset + 2] = point[2];
    }
    return output;
  };
  const resetPose = {
    origin: [0, 0, 0] as PhysicsVector,
    rotation: [0, 0, 0, 1] as PhysicsQuaternion,
  };
  if (shape.kind === 'convex-compound')
    return { ...shape, ...resetPose, pieces: shape.pieces.map(projectVertices) };
  if (shape.kind === 'trimesh') {
    const indices = new Uint32Array(shape.indices);
    const [m0 = 0, m1 = 0, m2 = 0, , m4 = 0, m5 = 0, m6 = 0, , m8 = 0, m9 = 0, m10 = 0] = m;
    const det = m0 * (m5 * m10 - m9 * m6) - m4 * (m1 * m10 - m9 * m2) + m8 * (m1 * m6 - m5 * m2);
    if (det < 0)
      for (let i = 0; i < indices.length; i += 3) {
        const second = indices[i + 1] as number;
        indices[i + 1] = indices[i + 2] as number;
        indices[i + 2] = second;
      }
    return { ...shape, ...resetPose, vertices: projectVertices(shape.vertices), indices };
  }
  throw new Error(`Source-owned affine transform cannot project ${shape.kind} geometry`);
}
