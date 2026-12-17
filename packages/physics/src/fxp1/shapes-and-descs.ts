// Rapier-compatible Shapes, Ray, RigidBodyDesc, ColliderDesc, JointData,
// and EventQueue classes for the Zero-WASM FXP1 Native Physics backend.

import {
  Fxp1ActiveCollisionTypes,
  Fxp1ActiveEvents,
  Fxp1ActiveHooks,
  Fxp1CoefficientCombineRule,
  Fxp1JointType,
  Fxp1MotorModel,
  Fxp1RigidBodyType,
  Fxp1ShapeType,
} from './enums.js';

export interface Fxp1Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Fxp1Quat {
  x: number;
  y: number;
  z: number;
  w: number;
}

export function normVec3(v: { x: number; y: number; z?: number } | undefined): Fxp1Vec3 {
  return { x: v?.x ?? 0, y: v?.y ?? 0, z: v?.z ?? 0 };
}

export function normUnitQuat(
  r: { x: number; y: number; z: number; w: number } | number | undefined,
): Fxp1Quat {
  if (typeof r === 'number') {
    const half = r * 0.5;
    return { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) };
  }
  const x = r?.x ?? 0;
  const y = r?.y ?? 0;
  const z = r?.z ?? 0;
  const w = r?.w ?? 1;
  const n2 = x * x + y * y + z * z + w * w;
  if (!(n2 > 1e-12) || !Number.isFinite(n2)) return { x: 0, y: 0, z: 0, w: 1 };
  const inv = 1 / Math.sqrt(n2);
  return { x: x * inv, y: y * inv, z: z * inv, w: w * inv };
}

export const normQuat = normUnitQuat;

function rotatePoint(q: Fxp1Quat, x: number, y: number, z: number): Fxp1Vec3 {
  const tx = 2 * (q.y * z - q.z * y);
  const ty = 2 * (q.z * x - q.x * z);
  const tz = 2 * (q.x * y - q.y * x);
  return {
    x: x + q.w * tx + q.y * tz - q.z * ty,
    y: y + q.w * ty + q.z * tx - q.x * tz,
    z: z + q.w * tz + q.x * ty - q.y * tx,
  };
}

/** Exact 3D separating-axis OBB-vs-OBB intersection test for intersectsBodyObb. */
export function obbIntersectsObb(
  posA: Fxp1Vec3,
  rotA: Fxp1Quat,
  halfA: Fxp1Vec3,
  posB: Fxp1Vec3,
  rotB: Fxp1Quat,
  halfB: Fxp1Vec3,
): boolean {
  const A = [rotatePoint(rotA, 1, 0, 0), rotatePoint(rotA, 0, 1, 0), rotatePoint(rotA, 0, 0, 1)];
  const B = [rotatePoint(rotB, 1, 0, 0), rotatePoint(rotB, 0, 1, 0), rotatePoint(rotB, 0, 0, 1)];
  const ha = [halfA.x, halfA.y, halfA.z];
  const hb = [halfB.x, halfB.y, halfB.z];
  const dx = posB.x - posA.x;
  const dy = posB.y - posA.y;
  const dz = posB.z - posA.z;
  const dot = (u: Fxp1Vec3, v: Fxp1Vec3) => u.x * v.x + u.y * v.y + u.z * v.z;
  const t = [
    dx * (A[0] as Fxp1Vec3).x + dy * (A[0] as Fxp1Vec3).y + dz * (A[0] as Fxp1Vec3).z,
    dx * (A[1] as Fxp1Vec3).x + dy * (A[1] as Fxp1Vec3).y + dz * (A[1] as Fxp1Vec3).z,
    dx * (A[2] as Fxp1Vec3).x + dy * (A[2] as Fxp1Vec3).y + dz * (A[2] as Fxp1Vec3).z,
  ];
  const R = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const AbsR = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const rij = dot(A[i] as Fxp1Vec3, B[j] as Fxp1Vec3);
      (R[i] as number[])[j] = rij;
      (AbsR[i] as number[])[j] = Math.abs(rij) + 1e-7;
    }
  }
  for (let i = 0; i < 3; i++) {
    const row = AbsR[i] as number[];
    const rb =
      (hb[0] as number) * (row[0] as number) +
      (hb[1] as number) * (row[1] as number) +
      (hb[2] as number) * (row[2] as number);
    if (Math.abs(t[i] as number) > (ha[i] as number) + rb) return false;
  }
  for (let j = 0; j < 3; j++) {
    const ra =
      (ha[0] as number) * ((AbsR[0] as number[])[j] as number) +
      (ha[1] as number) * ((AbsR[1] as number[])[j] as number) +
      (ha[2] as number) * ((AbsR[2] as number[])[j] as number);
    const tj =
      (t[0] as number) * ((R[0] as number[])[j] as number) +
      (t[1] as number) * ((R[1] as number[])[j] as number) +
      (t[2] as number) * ((R[2] as number[])[j] as number);
    if (Math.abs(tj) > ra + (hb[j] as number)) return false;
  }
  for (let i = 0; i < 3; i++) {
    const i1 = (i + 1) % 3;
    const i2 = (i + 2) % 3;
    for (let j = 0; j < 3; j++) {
      const j1 = (j + 1) % 3;
      const j2 = (j + 2) % 3;
      const ra =
        (ha[i1] as number) * ((AbsR[i2] as number[])[j] as number) +
        (ha[i2] as number) * ((AbsR[i1] as number[])[j] as number);
      const rb =
        (hb[j1] as number) * ((AbsR[i] as number[])[j2] as number) +
        (hb[j2] as number) * ((AbsR[i] as number[])[j1] as number);
      const val =
        (t[i2] as number) * ((R[i1] as number[])[j] as number) -
        (t[i1] as number) * ((R[i2] as number[])[j] as number);
      if (Math.abs(val) > ra + rb) return false;
    }
  }
  return true;
}

export class Fxp1Ray {
  origin: Fxp1Vec3;
  dir: Fxp1Vec3;
  constructor(
    origin: { x: number; y: number; z?: number },
    dir: { x: number; y: number; z?: number },
  ) {
    this.origin = normVec3(origin);
    this.dir = normVec3(dir);
  }
  pointAt(t: number): Fxp1Vec3 {
    return {
      x: this.origin.x + this.dir.x * t,
      y: this.origin.y + this.dir.y * t,
      z: this.origin.z + this.dir.z * t,
    };
  }
}

export class Fxp1SdpMatrix3 {
  elements: Float32Array;
  constructor(elements?: Float32Array | ArrayLike<number>) {
    this.elements = elements ? Float32Array.from(elements) : new Float32Array(6);
  }
  get m11(): number {
    return this.elements[0] ?? 0;
  }
  get m12(): number {
    return this.elements[1] ?? 0;
  }
  get m21(): number {
    return this.elements[1] ?? 0;
  }
  get m13(): number {
    return this.elements[2] ?? 0;
  }
  get m31(): number {
    return this.elements[2] ?? 0;
  }
  get m22(): number {
    return this.elements[3] ?? 0;
  }
  get m23(): number {
    return this.elements[4] ?? 0;
  }
  get m32(): number {
    return this.elements[4] ?? 0;
  }
  get m33(): number {
    return this.elements[5] ?? 0;
  }
}

export interface StandaloneShapeQueryHooks {
  castRay(
    shape: Fxp1AnyShape,
    pos: Fxp1Vec3,
    rot: Fxp1Quat,
    orig: Fxp1Vec3,
    dir: Fxp1Vec3,
    maxToi: number,
    solid: boolean,
  ): {
    timeOfImpact: number;
    normal: Fxp1Vec3;
    featureType: number;
    featureId: number | undefined;
  } | null;
  projectPoint(
    shape: Fxp1AnyShape,
    pos: Fxp1Vec3,
    rot: Fxp1Quat,
    pt: Fxp1Vec3,
    solid: boolean,
  ): { point: Fxp1Vec3; isInside: boolean };
  containsPoint(shape: Fxp1AnyShape, pos: Fxp1Vec3, rot: Fxp1Quat, pt: Fxp1Vec3): boolean;
  intersectsRay(
    shape: Fxp1AnyShape,
    pos: Fxp1Vec3,
    rot: Fxp1Quat,
    orig: Fxp1Vec3,
    dir: Fxp1Vec3,
    maxToi: number,
  ): boolean;
  intersectsShape(
    shape1: Fxp1AnyShape,
    pos1: Fxp1Vec3,
    rot1: Fxp1Quat,
    shape2: Fxp1AnyShape,
    pos2: Fxp1Vec3,
    rot2: Fxp1Quat,
  ): boolean;
  contactShape(
    shape1: Fxp1AnyShape,
    pos1: Fxp1Vec3,
    rot1: Fxp1Quat,
    shape2: Fxp1AnyShape,
    pos2: Fxp1Vec3,
    rot2: Fxp1Quat,
    prediction: number,
  ): {
    distance: number;
    point1: Fxp1Vec3;
    point2: Fxp1Vec3;
    normal1: Fxp1Vec3;
    normal2: Fxp1Vec3;
  } | null;
  castShape(
    shape1: Fxp1AnyShape,
    pos1: Fxp1Vec3,
    rot1: Fxp1Quat,
    vel1: Fxp1Vec3,
    shape2: Fxp1AnyShape,
    pos2: Fxp1Vec3,
    rot2: Fxp1Quat,
    vel2: Fxp1Vec3,
    targetDist: number,
    maxToi: number,
    stopAtPen: boolean,
  ): {
    time_of_impact: number;
    witness1: Fxp1Vec3;
    witness2: Fxp1Vec3;
    normal1: Fxp1Vec3;
    normal2: Fxp1Vec3;
  } | null;
}

let standaloneShapeHooks: StandaloneShapeQueryHooks | undefined;

export function registerStandaloneShapeQueryHooks(hooks: StandaloneShapeQueryHooks): void {
  standaloneShapeHooks = hooks;
}

export abstract class Fxp1BaseShape {
  abstract readonly type: number;

  intoRaw(): this {
    return this;
  }

  free(): void {}

  castRay(
    ray: Fxp1Ray,
    shapePos: { x: number; y: number; z?: number },
    shapeRot: { x: number; y: number; z: number; w: number } | number,
    maxToi: number,
    solid: boolean,
  ): number {
    const hit = this.castRayAndGetNormal(ray, shapePos, shapeRot, maxToi, solid);
    return hit ? hit.timeOfImpact : -1;
  }

  castRayAndGetNormal(
    ray: Fxp1Ray,
    shapePos: { x: number; y: number; z?: number },
    shapeRot: { x: number; y: number; z: number; w: number } | number,
    maxToi: number,
    solid: boolean,
  ) {
    if (!standaloneShapeHooks) return null;
    return standaloneShapeHooks.castRay(
      this as unknown as Fxp1AnyShape,
      normVec3(shapePos),
      normQuat(shapeRot),
      ray.origin,
      ray.dir,
      maxToi,
      solid,
    );
  }

  intersectsRay(
    ray: Fxp1Ray,
    shapePos: { x: number; y: number; z?: number },
    shapeRot: { x: number; y: number; z: number; w: number } | number,
    maxToi: number,
  ): boolean {
    if (!standaloneShapeHooks) return false;
    return standaloneShapeHooks.intersectsRay(
      this as unknown as Fxp1AnyShape,
      normVec3(shapePos),
      normQuat(shapeRot),
      ray.origin,
      ray.dir,
      maxToi,
    );
  }

  projectPoint(
    shapePos: { x: number; y: number; z?: number },
    shapeRot: { x: number; y: number; z: number; w: number } | number,
    point: { x: number; y: number; z?: number },
    solid: boolean,
  ) {
    if (!standaloneShapeHooks) return { point: normVec3(point), isInside: false };
    return standaloneShapeHooks.projectPoint(
      this as unknown as Fxp1AnyShape,
      normVec3(shapePos),
      normQuat(shapeRot),
      normVec3(point),
      solid,
    );
  }

  containsPoint(
    shapePos: { x: number; y: number; z?: number },
    shapeRot: { x: number; y: number; z: number; w: number } | number,
    point: { x: number; y: number; z?: number },
  ): boolean {
    if (!standaloneShapeHooks) return false;
    return standaloneShapeHooks.containsPoint(
      this as unknown as Fxp1AnyShape,
      normVec3(shapePos),
      normQuat(shapeRot),
      normVec3(point),
    );
  }

  intersectsShape(
    pos1: { x: number; y: number; z?: number },
    rot1: { x: number; y: number; z: number; w: number } | number,
    shape2: Fxp1AnyShape,
    pos2: { x: number; y: number; z?: number },
    rot2: { x: number; y: number; z: number; w: number } | number,
  ): boolean {
    if (standaloneShapeHooks) {
      return standaloneShapeHooks.intersectsShape(
        this as unknown as Fxp1AnyShape,
        normVec3(pos1),
        normQuat(rot1),
        shape2,
        normVec3(pos2),
        normQuat(rot2),
      );
    }
    return false;
  }

  contactShape(
    pos1: { x: number; y: number; z?: number },
    rot1: { x: number; y: number; z: number; w: number } | number,
    shape2: Fxp1AnyShape,
    pos2: { x: number; y: number; z?: number },
    rot2: { x: number; y: number; z: number; w: number } | number,
    prediction: number,
  ) {
    if (!standaloneShapeHooks) return null;
    return standaloneShapeHooks.contactShape(
      this as unknown as Fxp1AnyShape,
      normVec3(pos1),
      normQuat(rot1),
      shape2,
      normVec3(pos2),
      normQuat(rot2),
      prediction,
    );
  }

  castShape(
    pos1: { x: number; y: number; z?: number },
    rot1: { x: number; y: number; z: number; w: number } | number,
    vel1: { x: number; y: number; z?: number },
    shape2: Fxp1AnyShape,
    pos2: { x: number; y: number; z?: number },
    rot2: { x: number; y: number; z: number; w: number } | number,
    vel2: { x: number; y: number; z?: number },
    targetDist: number,
    maxToi: number,
    stopAtPenetration: boolean,
  ) {
    if (!standaloneShapeHooks) return null;
    return standaloneShapeHooks.castShape(
      this as unknown as Fxp1AnyShape,
      normVec3(pos1),
      normQuat(rot1),
      normVec3(vel1),
      shape2,
      normVec3(pos2),
      normQuat(rot2),
      normVec3(vel2),
      targetDist,
      maxToi,
      stopAtPenetration,
    );
  }
}

export class Fxp1Ball extends Fxp1BaseShape {
  readonly type = Fxp1ShapeType.Ball;
  radius: number;
  constructor(radius: number) {
    super();
    this.radius = radius;
  }
}

export class Fxp1Cuboid extends Fxp1BaseShape {
  readonly type = Fxp1ShapeType.Cuboid;
  halfExtents: Fxp1Vec3;
  constructor(hx: number, hy: number, hz = 0) {
    super();
    this.halfExtents = { x: hx, y: hy, z: hz };
  }
  override intersectsShape(
    pos1: { x: number; y: number; z?: number },
    rot1: { x: number; y: number; z: number; w: number } | number,
    shape2: Fxp1AnyShape,
    pos2: { x: number; y: number; z?: number },
    rot2: { x: number; y: number; z: number; w: number } | number,
  ): boolean {
    if (standaloneShapeHooks) {
      return super.intersectsShape(pos1, rot1, shape2, pos2, rot2);
    }
    const p1 = normVec3(pos1);
    const q1 = normQuat(rot1);
    const p2 = normVec3(pos2);
    const q2 = normQuat(rot2);
    if ('halfExtents' in shape2) {
      return obbIntersectsObb(p1, q1, this.halfExtents, p2, q2, shape2.halfExtents);
    }
    const r = 'radius' in shape2 ? shape2.radius : 0;
    return obbIntersectsObb(p1, q1, this.halfExtents, p2, q2, { x: r, y: r, z: r });
  }
}

export class Fxp1RoundCuboid extends Fxp1BaseShape {
  readonly type = Fxp1ShapeType.RoundCuboid;
  halfExtents: Fxp1Vec3;
  borderRadius: number;
  constructor(hx: number, hy: number, hz: number, borderRadius: number) {
    super();
    this.halfExtents = { x: hx, y: hy, z: hz };
    this.borderRadius = borderRadius;
  }
}

export class Fxp1Capsule extends Fxp1BaseShape {
  readonly type = Fxp1ShapeType.Capsule;
  halfHeight: number;
  radius: number;
  constructor(halfHeight: number, radius: number) {
    super();
    this.halfHeight = halfHeight;
    this.radius = radius;
  }
}

export class Fxp1Cylinder extends Fxp1BaseShape {
  readonly type = Fxp1ShapeType.Cylinder;
  halfHeight: number;
  radius: number;
  constructor(halfHeight: number, radius: number) {
    super();
    this.halfHeight = halfHeight;
    this.radius = radius;
  }
}

export class Fxp1RoundCylinder extends Fxp1BaseShape {
  readonly type = Fxp1ShapeType.RoundCylinder;
  halfHeight: number;
  radius: number;
  borderRadius: number;
  constructor(halfHeight: number, radius: number, borderRadius: number) {
    super();
    this.halfHeight = halfHeight;
    this.radius = radius;
    this.borderRadius = borderRadius;
  }
}

export class Fxp1Cone extends Fxp1BaseShape {
  readonly type = Fxp1ShapeType.Cone;
  halfHeight: number;
  radius: number;
  constructor(halfHeight: number, radius: number) {
    super();
    this.halfHeight = halfHeight;
    this.radius = radius;
  }
}

export class Fxp1RoundCone extends Fxp1BaseShape {
  readonly type = Fxp1ShapeType.RoundCone;
  halfHeight: number;
  radius: number;
  borderRadius: number;
  constructor(halfHeight: number, radius: number, borderRadius: number) {
    super();
    this.halfHeight = halfHeight;
    this.radius = radius;
    this.borderRadius = borderRadius;
  }
}

export class Fxp1Segment extends Fxp1BaseShape {
  readonly type = Fxp1ShapeType.Segment;
  a: Fxp1Vec3;
  b: Fxp1Vec3;
  constructor(a: { x: number; y: number; z?: number }, b: { x: number; y: number; z?: number }) {
    super();
    this.a = normVec3(a);
    this.b = normVec3(b);
  }
}

export class Fxp1Triangle extends Fxp1BaseShape {
  readonly type = Fxp1ShapeType.Triangle;
  a: Fxp1Vec3;
  b: Fxp1Vec3;
  c: Fxp1Vec3;
  constructor(
    a: { x: number; y: number; z?: number },
    b: { x: number; y: number; z?: number },
    c: { x: number; y: number; z?: number },
  ) {
    super();
    this.a = normVec3(a);
    this.b = normVec3(b);
    this.c = normVec3(c);
  }
}

export class Fxp1Polyline extends Fxp1BaseShape {
  readonly type = Fxp1ShapeType.Polyline;
  vertices: Float32Array;
  indices: Uint32Array;
  constructor(vertices: Float32Array, indices?: Uint32Array | null, is2D = false) {
    super();
    const stride = is2D ? 2 : 3;
    const count = Math.floor(vertices.length / stride);
    if (stride === 2) {
      const v3 = new Float32Array(count * 3);
      for (let i = 0; i < count; i++) {
        v3[i * 3] = vertices[i * 2] ?? 0;
        v3[i * 3 + 1] = vertices[i * 2 + 1] ?? 0;
      }
      this.vertices = v3;
    } else {
      this.vertices = Float32Array.from(vertices);
    }
    if (indices) {
      this.indices = Uint32Array.from(indices);
    } else {
      const segs = Math.max(0, count - 1);
      this.indices = new Uint32Array(segs * 2);
      for (let i = 0; i < segs; i++) {
        this.indices[i * 2] = i;
        this.indices[i * 2 + 1] = i + 1;
      }
    }
  }
}

export class Fxp1HalfSpace extends Fxp1BaseShape {
  readonly type = Fxp1ShapeType.HalfSpace;
  normal: Fxp1Vec3;
  constructor(normal: { x: number; y: number; z?: number }) {
    super();
    this.normal = normVec3(normal);
  }
}

export class Fxp1ConvexPolyhedron extends Fxp1BaseShape {
  readonly type = Fxp1ShapeType.ConvexPolyhedron;
  vertices: Float32Array;
  indices: Uint32Array | undefined;
  constructor(vertices: Float32Array, indices?: Uint32Array | null) {
    super();
    this.vertices = vertices instanceof Float32Array ? vertices : Float32Array.from(vertices);
    this.indices = indices
      ? indices instanceof Uint32Array
        ? indices
        : Uint32Array.from(indices)
      : undefined;
  }
}

export class Fxp1RoundConvexPolyhedron extends Fxp1BaseShape {
  readonly type = Fxp1ShapeType.RoundConvexPolyhedron;
  vertices: Float32Array;
  indices: Uint32Array | undefined;
  borderRadius: number;
  constructor(
    vertices: Float32Array,
    indices: Uint32Array | null | undefined,
    borderRadius: number,
  ) {
    super();
    this.vertices = Float32Array.from(vertices);
    this.indices = indices ? Uint32Array.from(indices) : undefined;
    this.borderRadius = borderRadius;
  }
}

export class Fxp1TriMesh extends Fxp1BaseShape {
  readonly type = Fxp1ShapeType.TriMesh;
  vertices: Float32Array;
  indices: Uint32Array;
  flags: number;
  constructor(vertices: Float32Array, indices: Uint32Array, flags = 0) {
    super();
    this.vertices = Float32Array.from(vertices);
    this.indices = Uint32Array.from(indices);
    this.flags = flags;
  }
}

export class Fxp1Heightfield extends Fxp1BaseShape {
  readonly type = Fxp1ShapeType.HeightField;
  nrows: number;
  ncols: number;
  heights: Float32Array;
  scale: Fxp1Vec3;
  flags: number;
  readonly is2D: boolean;
  constructor(
    nrows: number,
    ncols: number,
    heights: Float32Array,
    scale: { x: number; y: number; z?: number },
    flags = 0,
    is2D = false,
  ) {
    super();
    this.nrows = nrows;
    this.ncols = ncols;
    this.heights = Float32Array.from(heights);
    this.scale = normVec3(scale);
    this.flags = flags;
    this.is2D = is2D;
  }
}

function validateVoxelRegions(
  regions: Int32Array,
  voxelSize: { x: number; y: number; z?: number },
): void {
  const vz = voxelSize.z ?? 1;
  if (
    !(voxelSize.x > 0 && Number.isFinite(voxelSize.x)) ||
    !(voxelSize.y > 0 && Number.isFinite(voxelSize.y)) ||
    !(vz > 0 && Number.isFinite(vz))
  ) {
    throw new Error('voxelSize must contain finite positive extents');
  }
  if (regions.length === 0 || regions.length % 6 !== 0) {
    throw new Error('voxelRegions requires non-empty [minX,minY,minZ,maxX,maxY,maxZ] sextuples');
  }
  for (let i = 0; i < regions.length; i += 6) {
    if (
      (regions[i] as number) >= (regions[i + 3] as number) ||
      (regions[i + 1] as number) >= (regions[i + 4] as number) ||
      (regions[i + 2] as number) >= (regions[i + 5] as number)
    ) {
      throw new Error('voxelRegions box min must be strictly less than max');
    }
  }
}

function materializeVoxelCoords(voxels: Fxp1Voxels): Int32Array {
  const seen = new Set<string>();
  const coords: number[] = [];
  if (voxels.regions) {
    const r = voxels.regions;
    for (let i = 0; i < r.length; i += 6) {
      const minX = r[i] as number;
      const minY = r[i + 1] as number;
      const minZ = r[i + 2] as number;
      const maxX = r[i + 3] as number;
      const maxY = r[i + 4] as number;
      const maxZ = r[i + 5] as number;
      for (let z = minZ; z < maxZ; z++) {
        for (let y = minY; y < maxY; y++) {
          for (let x = minX; x < maxX; x++) {
            const key = `${x}/${y}/${z}`;
            if (seen.has(key)) continue;
            seen.add(key);
            coords.push(x, y, z);
          }
        }
      }
    }
  } else if (voxels.gridCoords) {
    const g = voxels.gridCoords;
    for (let i = 0; i + 2 < g.length; i += 3) {
      const x = g[i] as number;
      const y = g[i + 1] as number;
      const z = g[i + 2] as number;
      const key = `${x}/${y}/${z}`;
      if (seen.has(key)) continue;
      seen.add(key);
      coords.push(x, y, z);
    }
  } else if (voxels.points) {
    const p = voxels.points;
    const vx = Math.max(1e-6, voxels.voxelSize.x);
    const vy = Math.max(1e-6, voxels.voxelSize.y);
    const vz = Math.max(1e-6, voxels.voxelSize.z || 1);
    for (let i = 0; i + 2 < p.length; i += 3) {
      const x = Math.floor((p[i] as number) / vx);
      const y = Math.floor((p[i + 1] as number) / vy);
      const z = Math.floor((p[i + 2] as number) / vz);
      const key = `${x}/${y}/${z}`;
      if (seen.has(key)) continue;
      seen.add(key);
      coords.push(x, y, z);
    }
  }
  return Int32Array.from(coords);
}

export class Fxp1Voxels extends Fxp1BaseShape {
  readonly type = Fxp1ShapeType.Voxels;
  voxelSize: Fxp1Vec3;
  gridCoords: Int32Array | undefined;
  regions: Int32Array | undefined;
  points: Float32Array | undefined;
  private cachedData: Int32Array | undefined;

  constructor(
    dataOrVoxelSize: Int32Array | Float32Array | { x: number; y: number; z?: number },
    voxelSizeOrOpts:
      | { x: number; y: number; z?: number }
      | { gridCoords?: Int32Array; regions?: Int32Array; points?: Float32Array },
    isPoints?: boolean,
  ) {
    super();
    if (dataOrVoxelSize instanceof Int32Array) {
      const vs = voxelSizeOrOpts as { x: number; y: number; z?: number };
      this.voxelSize = { x: vs.x, y: vs.y, z: vs.z ?? 1 };
      this.gridCoords = Int32Array.from(dataOrVoxelSize);
    } else if (dataOrVoxelSize instanceof Float32Array) {
      const vs = voxelSizeOrOpts as { x: number; y: number; z?: number };
      this.voxelSize = { x: vs.x, y: vs.y, z: vs.z ?? 1 };
      this.points = Float32Array.from(dataOrVoxelSize);
    } else {
      const vs = dataOrVoxelSize;
      const opts = voxelSizeOrOpts as {
        gridCoords?: Int32Array;
        regions?: Int32Array;
        points?: Float32Array;
      };
      this.voxelSize = { x: vs.x, y: vs.y, z: vs.z ?? 1 };
      this.gridCoords = opts.gridCoords ? Int32Array.from(opts.gridCoords) : undefined;
      this.regions = opts.regions ? Int32Array.from(opts.regions) : undefined;
      this.points =
        opts.points || isPoints
          ? opts.points
            ? Float32Array.from(opts.points)
            : undefined
          : undefined;
    }
  }

  static fromRegions(
    regions: Int32Array,
    voxelSize: { x: number; y: number; z?: number },
  ): Fxp1Voxels {
    const vz = voxelSize.z ?? 1;
    if (
      !(voxelSize.x > 0 && Number.isFinite(voxelSize.x)) ||
      !(voxelSize.y > 0 && Number.isFinite(voxelSize.y)) ||
      !(vz > 0 && Number.isFinite(vz))
    ) {
      throw new Error('Invalid voxelSize: dimensions must be finite and > 0');
    }
    if (regions.length % 6 !== 0) {
      throw new Error('Invalid voxel regions length: expected multiple of 6');
    }
    const MAX_COORD = 0x20000000;
    for (let i = 0; i < regions.length; i += 6) {
      const x0 = regions[i] as number,
        y0 = regions[i + 1] as number,
        z0 = regions[i + 2] as number;
      const x1 = regions[i + 3] as number,
        y1 = regions[i + 4] as number,
        z1 = regions[i + 5] as number;
      if (x0 >= x1 || y0 >= y1 || z0 >= z1) {
        throw new Error('Invalid empty or inverted voxel region bounds');
      }
      if (
        Math.abs(x0) >= MAX_COORD ||
        Math.abs(y0) >= MAX_COORD ||
        Math.abs(z0) >= MAX_COORD ||
        Math.abs(x1) >= MAX_COORD ||
        Math.abs(y1) >= MAX_COORD ||
        Math.abs(z1) >= MAX_COORD
      ) {
        throw new Error('Voxel region coordinates exceed chunk index bounds');
      }
    }
    validateVoxelRegions(regions, voxelSize);
    return new Fxp1Voxels(voxelSize, { regions });
  }

  get data(): Int32Array {
    if (!this.cachedData) this.cachedData = materializeVoxelCoords(this);
    return this.cachedData;
  }

  invalidateCache(): void {
    this.cachedData = undefined;
  }

  mutateVoxels(coords: Int32Array, filled: boolean): number {
    if (coords.length % 3 !== 0) throw new Error('Voxel coordinates must be [x,y,z] triplets');
    const MAX_COORD = 0x20000000;
    for (let i = 0; i < coords.length; i++) {
      if (Math.abs(coords[i] as number) >= MAX_COORD) {
        throw new Error('Voxel coordinate exceeds chunk index bounds');
      }
    }
    if (coords.length % 3 !== 0) throw new Error('setVoxels expects [x,y,z] triplets');
    const cur = this.data;
    const map = new Map<string, readonly [number, number, number]>();
    for (let i = 0; i < cur.length; i += 3) {
      const x = cur[i] as number;
      const y = cur[i + 1] as number;
      const z = cur[i + 2] as number;
      map.set(`${x}/${y}/${z}`, [x, y, z]);
    }
    let changed = 0;
    for (let i = 0; i < coords.length; i += 3) {
      const x = coords[i] as number;
      const y = coords[i + 1] as number;
      const z = coords[i + 2] as number;
      const key = `${x}/${y}/${z}`;
      if (filled) {
        if (!map.has(key)) {
          map.set(key, [x, y, z]);
          changed++;
        }
      } else if (map.delete(key)) {
        changed++;
      }
    }
    const next = new Int32Array(map.size * 3);
    let ptr = 0;
    for (const [x, y, z] of map.values()) {
      next[ptr++] = x;
      next[ptr++] = y;
      next[ptr++] = z;
    }
    this.regions = undefined;
    this.points = undefined;
    this.gridCoords = next;
    this.cachedData = next;
    return changed;
  }

  cloneWithEdits(
    removed: Int32Array,
    added: Int32Array,
    scale?: { x: number; y: number; z?: number },
  ): Fxp1Voxels {
    if (removed.length % 3 !== 0 || added.length % 3 !== 0) {
      throw new Error('voxel edits require [x,y,z] coordinate triplets');
    }
    const vs = scale
      ? {
          x: this.voxelSize.x * scale.x,
          y: this.voxelSize.y * scale.y,
          z: this.voxelSize.z * (scale.z ?? 1),
        }
      : { ...this.voxelSize };
    const clone = new Fxp1Voxels(this.data, vs);
    if (removed.length > 0) clone.mutateVoxels(removed, false);
    if (added.length > 0) clone.mutateVoxels(added, true);
    return clone;
  }
}

export class Fxp1Compound extends Fxp1BaseShape {
  readonly type = Fxp1ShapeType.Compound;
  shapes: Fxp1AnyShape[];
  positions: Fxp1Vec3[];
  rotations: Fxp1Quat[];
  constructor(shapes: Fxp1AnyShape[], positions: Fxp1Vec3[], rotations: Fxp1Quat[]) {
    super();
    this.shapes = shapes;
    this.positions = positions;
    this.rotations = rotations;
  }
}

export class Fxp1SharedShape {
  readonly type = 'shared' as const;
  readonly geometry: number;
  readonly scale: Fxp1Vec3;
  constructor(geometry: number, scale?: { x: number; y: number; z?: number }) {
    this.geometry = geometry;
    this.scale = scale ? { x: scale.x, y: scale.y, z: scale.z ?? 1 } : { x: 1, y: 1, z: 1 };
  }
}

export type Fxp1AnyShape =
  | Fxp1Ball
  | Fxp1Cuboid
  | Fxp1RoundCuboid
  | Fxp1Capsule
  | Fxp1Cylinder
  | Fxp1RoundCylinder
  | Fxp1Cone
  | Fxp1RoundCone
  | Fxp1Segment
  | Fxp1Triangle
  | Fxp1Polyline
  | Fxp1HalfSpace
  | Fxp1ConvexPolyhedron
  | Fxp1RoundConvexPolyhedron
  | Fxp1TriMesh
  | Fxp1Heightfield
  | Fxp1Voxels
  | Fxp1Compound
  | Fxp1SharedShape;

export class Fxp1RigidBodyDesc {
  status: number;
  translation: Fxp1Vec3 = { x: 0, y: 0, z: 0 };
  rotation: Fxp1Quat = { x: 0, y: 0, z: 0, w: 1 };
  rotationAngle2D = 0;
  linvel: Fxp1Vec3 = { x: 0, y: 0, z: 0 };
  angvel: Fxp1Vec3 = { x: 0, y: 0, z: 0 };
  angvel2D = 0;
  gravityScale = 1;
  linearDamping = 0;
  angularDamping = 0;
  canSleep = true;
  sleeping = false;
  ccdEnabled = false;
  softCcdPrediction = 0;
  additionalMass = 0;
  additionalMassProps:
    | {
        mass: number;
        centerOfMass: Fxp1Vec3;
        principalAngularInertia: Fxp1Vec3;
        angularInertiaLocalFrame: Fxp1Quat;
      }
    | undefined;
  additionalSolverIterations = 0;
  translationsEnabled: [boolean, boolean, boolean] = [true, true, true];
  rotationsEnabled: [boolean, boolean, boolean] = [true, true, true];
  dominanceGroup = 0;
  userData: unknown;
  enabled = true;

  constructor(status: number) {
    this.status = status;
  }

  static dynamic(): Fxp1RigidBodyDesc {
    return new Fxp1RigidBodyDesc(Fxp1RigidBodyType.Dynamic);
  }
  static fixed(): Fxp1RigidBodyDesc {
    return new Fxp1RigidBodyDesc(Fxp1RigidBodyType.Fixed);
  }
  static kinematicPositionBased(): Fxp1RigidBodyDesc {
    return new Fxp1RigidBodyDesc(Fxp1RigidBodyType.KinematicPositionBased);
  }
  static kinematicVelocityBased(): Fxp1RigidBodyDesc {
    return new Fxp1RigidBodyDesc(Fxp1RigidBodyType.KinematicVelocityBased);
  }

  setTranslation(xOrVec: number | { x: number; y: number; z?: number }, y = 0, z = 0): this {
    this.translation = typeof xOrVec === 'number' ? { x: xOrVec, y, z } : normVec3(xOrVec);
    return this;
  }
  setRotation(rot: { x: number; y: number; z: number; w: number } | number): this {
    if (typeof rot === 'number') {
      this.rotationAngle2D = rot;
      this.rotation = normQuat(rot);
    } else {
      this.rotation = normQuat(rot);
      this.rotationAngle2D = 2 * Math.atan2(this.rotation.z, this.rotation.w);
    }
    return this;
  }
  setLinvel(xOrVec: number | { x: number; y: number; z?: number }, y = 0, z = 0): this {
    this.linvel = typeof xOrVec === 'number' ? { x: xOrVec, y, z } : normVec3(xOrVec);
    return this;
  }
  setAngvel(v: { x: number; y: number; z: number } | number): this {
    if (typeof v === 'number') {
      this.angvel2D = v;
      this.angvel = { x: 0, y: 0, z: v };
    } else {
      this.angvel = normVec3(v);
      this.angvel2D = this.angvel.z;
    }
    return this;
  }
  setGravityScale(scale: number): this {
    this.gravityScale = scale;
    return this;
  }
  setLinearDamping(damping: number): this {
    this.linearDamping = damping;
    return this;
  }
  setAngularDamping(damping: number): this {
    this.angularDamping = damping;
    return this;
  }
  setCanSleep(can: boolean): this {
    this.canSleep = can;
    return this;
  }
  setSleeping(sleeping: boolean): this {
    this.sleeping = sleeping;
    return this;
  }
  setCcdEnabled(enabled: boolean): this {
    this.ccdEnabled = enabled;
    return this;
  }
  setSoftCcdPrediction(prediction: number): this {
    this.softCcdPrediction = prediction;
    return this;
  }
  setAdditionalMass(mass: number): this {
    this.additionalMass = mass;
    this.additionalMassProps = undefined;
    return this;
  }
  setAdditionalMassProperties(
    mass: number,
    centerOfMass: { x: number; y: number; z?: number },
    principalAngularInertia: { x: number; y: number; z?: number } | number,
    angularInertiaLocalFrame?: { x: number; y: number; z: number; w: number },
  ): this {
    this.additionalMassProps = {
      mass,
      centerOfMass: normVec3(centerOfMass),
      principalAngularInertia:
        typeof principalAngularInertia === 'number'
          ? { x: 0, y: 0, z: principalAngularInertia }
          : normVec3(principalAngularInertia),
      angularInertiaLocalFrame: normQuat(angularInertiaLocalFrame),
    };
    return this;
  }
  setAdditionalSolverIterations(iters: number): this {
    this.additionalSolverIterations = iters;
    return this;
  }
  lockTranslations(): this {
    this.translationsEnabled = [false, false, false];
    return this;
  }
  lockRotations(): this {
    this.rotationsEnabled = [false, false, false];
    return this;
  }
  enabledTranslations(enableX: boolean, enableY: boolean, enableZ = true): this {
    this.translationsEnabled = [enableX, enableY, enableZ];
    return this;
  }
  setEnabledTranslations(enableX: boolean, enableY: boolean, enableZ = true): this {
    return this.enabledTranslations(enableX, enableY, enableZ);
  }
  enabledRotations(enableX: boolean, enableY: boolean, enableZ: boolean): this {
    this.rotationsEnabled = [enableX, enableY, enableZ];
    return this;
  }
  setEnabledRotations(enableX: boolean, enableY: boolean, enableZ: boolean): this {
    return this.enabledRotations(enableX, enableY, enableZ);
  }
  setDominanceGroup(group: number): this {
    this.dominanceGroup = group;
    return this;
  }
  setUserData(data: unknown): this {
    this.userData = data;
    return this;
  }
  setEnabled(enabled: boolean): this {
    this.enabled = enabled;
    return this;
  }
}

function isCoplanarOrDegenerateHull3D(points: Float32Array): boolean {
  if (points.length < 12 || points.length % 3 !== 0) return true;
  for (let i = 0; i < points.length; i++) {
    if (!Number.isFinite(points[i])) return true;
  }
  const p0x = points[0] as number;
  const p0y = points[1] as number;
  const p0z = points[2] as number;
  let v1x = 0,
    v1y = 0,
    v1z = 0;
  let found1 = false;
  for (let i = 3; i < points.length; i += 3) {
    const dx = (points[i] as number) - p0x;
    const dy = (points[i + 1] as number) - p0y;
    const dz = (points[i + 2] as number) - p0z;
    if (dx * dx + dy * dy + dz * dz > 1e-12) {
      v1x = dx;
      v1y = dy;
      v1z = dz;
      found1 = true;
      break;
    }
  }
  if (!found1) return true;
  let found2 = false;
  for (let i = 3; i < points.length; i += 3) {
    const dx = (points[i] as number) - p0x;
    const dy = (points[i + 1] as number) - p0y;
    const dz = (points[i + 2] as number) - p0z;
    const cx = v1y * dz - v1z * dy;
    const cy = v1z * dx - v1x * dz;
    const cz = v1x * dy - v1y * dx;
    if (cx * cx + cy * cy + cz * cz > 1e-12) {
      found2 = true;
      break;
    }
  }
  return !found2;
}

export class Fxp1ColliderDesc {
  shape: Fxp1AnyShape;
  translation: Fxp1Vec3 = { x: 0, y: 0, z: 0 };
  rotation: Fxp1Quat = { x: 0, y: 0, z: 0, w: 1 };
  isSensor = false;
  friction = 0.5;
  frictionCombineRule: number = Fxp1CoefficientCombineRule.Average;
  restitution = 0.0;
  restitutionCombineRule: number = Fxp1CoefficientCombineRule.Average;
  density: number | undefined = 1.0;
  massPropsMode: 'density' | 'mass' | 'explicit' = 'density';
  explicitMass = 0;
  explicitCom: Fxp1Vec3 = { x: 0, y: 0, z: 0 };
  explicitInertia: Fxp1Vec3 = { x: 0, y: 0, z: 0 };
  explicitInertiaFrame: Fxp1Quat = { x: 0, y: 0, z: 0, w: 1 };
  collisionGroups = 0xffffffff;
  solverGroups = 0xffffffff;
  activeEvents: number = Fxp1ActiveEvents.NONE;
  activeHooks: number = Fxp1ActiveHooks.NONE;
  activeCollisionTypes: number = Fxp1ActiveCollisionTypes.DEFAULT;
  contactSkin = 0.0;
  contactForceEventThreshold = 0.0;
  enabled = true;

  constructor(
    shape:
      | Fxp1AnyShape
      | {
          readonly type: 'shared';
          readonly geometry: number;
          readonly scale?: { x: number; y: number; z?: number };
        },
  ) {
    if (shape.type === 'shared' && !(shape instanceof Fxp1SharedShape)) {
      this.shape = new Fxp1SharedShape(shape.geometry, shape.scale);
    } else {
      this.shape = shape as Fxp1AnyShape;
    }
  }

  static ball(radius: number): Fxp1ColliderDesc {
    return new Fxp1ColliderDesc(new Fxp1Ball(radius));
  }
  static cuboid(hx: number, hy: number, hz = 0): Fxp1ColliderDesc {
    return new Fxp1ColliderDesc(new Fxp1Cuboid(hx, hy, hz));
  }
  static roundCuboid(
    hx: number,
    hy: number,
    hzOrBorder: number,
    borderRadius?: number,
  ): Fxp1ColliderDesc {
    if (borderRadius === undefined) {
      return new Fxp1ColliderDesc(new Fxp1RoundCuboid(hx, hy, 0, hzOrBorder));
    }
    return new Fxp1ColliderDesc(new Fxp1RoundCuboid(hx, hy, hzOrBorder, borderRadius));
  }
  static capsule(halfHeight: number, radius: number): Fxp1ColliderDesc {
    return new Fxp1ColliderDesc(new Fxp1Capsule(halfHeight, radius));
  }
  static cylinder(halfHeight: number, radius: number): Fxp1ColliderDesc {
    return new Fxp1ColliderDesc(new Fxp1Cylinder(halfHeight, radius));
  }
  static roundCylinder(halfHeight: number, radius: number, borderRadius: number): Fxp1ColliderDesc {
    return new Fxp1ColliderDesc(new Fxp1RoundCylinder(halfHeight, radius, borderRadius));
  }
  static cone(halfHeight: number, radius: number): Fxp1ColliderDesc {
    return new Fxp1ColliderDesc(new Fxp1Cone(halfHeight, radius));
  }
  static roundCone(halfHeight: number, radius: number, borderRadius: number): Fxp1ColliderDesc {
    return new Fxp1ColliderDesc(new Fxp1RoundCone(halfHeight, radius, borderRadius));
  }
  static segment(
    a: { x: number; y: number; z?: number },
    b: { x: number; y: number; z?: number },
  ): Fxp1ColliderDesc {
    return new Fxp1ColliderDesc(new Fxp1Segment(a, b));
  }
  static triangle(
    a: { x: number; y: number; z?: number },
    b: { x: number; y: number; z?: number },
    c: { x: number; y: number; z?: number },
  ): Fxp1ColliderDesc {
    return new Fxp1ColliderDesc(new Fxp1Triangle(a, b, c));
  }
  static polyline(
    vertices: Float32Array,
    indices?: Uint32Array | null,
    is2D = false,
  ): Fxp1ColliderDesc {
    return new Fxp1ColliderDesc(new Fxp1Polyline(vertices, indices, is2D));
  }
  static halfspace(normal: { x: number; y: number; z?: number }): Fxp1ColliderDesc {
    return new Fxp1ColliderDesc(new Fxp1HalfSpace(normal));
  }
  static convexHull(points: Float32Array): Fxp1ColliderDesc | null {
    if (isCoplanarOrDegenerateHull3D(points)) return null;
    return new Fxp1ColliderDesc(new Fxp1ConvexPolyhedron(points));
  }
  static roundConvexHull(points: Float32Array, borderRadius: number): Fxp1ColliderDesc | null {
    if (isCoplanarOrDegenerateHull3D(points)) return null;
    return new Fxp1ColliderDesc(new Fxp1RoundConvexPolyhedron(points, null, borderRadius));
  }
  static convexMesh(points: Float32Array, indices?: Uint32Array | null): Fxp1ColliderDesc | null {
    if (points.length < 12 || points.length % 3 !== 0) return null;
    return new Fxp1ColliderDesc(new Fxp1ConvexPolyhedron(points, indices));
  }
  static trimesh(vertices: Float32Array, indices: Uint32Array, flags = 0): Fxp1ColliderDesc {
    return new Fxp1ColliderDesc(new Fxp1TriMesh(vertices, indices, flags));
  }
  static heightfield(
    nrowsOrHeights: number | Float32Array,
    ncolsOrScale: number | { x: number; y: number; z?: number },
    heightsOrFlags?: Float32Array | number,
    scale?: { x: number; y: number; z?: number } | number,
    flags = 0,
  ): Fxp1ColliderDesc {
    if (nrowsOrHeights instanceof Float32Array) {
      const s =
        typeof ncolsOrScale === 'number'
          ? { x: ncolsOrScale, y: ncolsOrScale, z: 1 }
          : ncolsOrScale;
      const fl = typeof heightsOrFlags === 'number' ? heightsOrFlags : 0;
      return new Fxp1ColliderDesc(
        new Fxp1Heightfield(nrowsOrHeights.length, 1, nrowsOrHeights, s, fl, true),
      );
    }
    const s =
      typeof scale === 'number' ? { x: scale, y: scale, z: 1 } : (scale ?? { x: 1, y: 1, z: 1 });
    return new Fxp1ColliderDesc(
      new Fxp1Heightfield(
        nrowsOrHeights,
        ncolsOrScale as number,
        heightsOrFlags as Float32Array,
        s,
        flags,
        false,
      ),
    );
  }
  static voxels(
    dataOrVoxelSize: Int32Array | Float32Array | { x: number; y: number; z?: number },
    voxelSizeOrData: { x: number; y: number; z?: number } | Int32Array | Float32Array,
  ): Fxp1ColliderDesc {
    if (dataOrVoxelSize instanceof Int32Array || dataOrVoxelSize instanceof Float32Array) {
      return new Fxp1ColliderDesc(
        new Fxp1Voxels(dataOrVoxelSize, voxelSizeOrData as { x: number; y: number; z?: number }),
      );
    }
    return new Fxp1ColliderDesc(
      new Fxp1Voxels(voxelSizeOrData as Int32Array | Float32Array, dataOrVoxelSize),
    );
  }
  static voxelRegions(
    regionsOrVoxelSize: Int32Array | { x: number; y: number; z?: number },
    voxelSizeOrRegions: { x: number; y: number; z?: number } | Int32Array,
  ): Fxp1ColliderDesc {
    const regions =
      regionsOrVoxelSize instanceof Int32Array
        ? regionsOrVoxelSize
        : (voxelSizeOrRegions as Int32Array);
    const voxelSize =
      regionsOrVoxelSize instanceof Int32Array
        ? (voxelSizeOrRegions as { x: number; y: number; z?: number })
        : regionsOrVoxelSize;
    return new Fxp1ColliderDesc(Fxp1Voxels.fromRegions(regions, voxelSize));
  }
  static voxelsFromPoints(
    pointsOrVoxelSize: Float32Array | { x: number; y: number; z?: number },
    voxelSizeOrPoints: { x: number; y: number; z?: number } | Float32Array,
  ): Fxp1ColliderDesc {
    const points =
      pointsOrVoxelSize instanceof Float32Array
        ? pointsOrVoxelSize
        : (voxelSizeOrPoints as Float32Array);
    const voxelSize =
      pointsOrVoxelSize instanceof Float32Array
        ? (voxelSizeOrPoints as { x: number; y: number; z?: number })
        : pointsOrVoxelSize;
    return new Fxp1ColliderDesc(new Fxp1Voxels(points, voxelSize));
  }
  static compound(
    shapesOrPairs:
      | readonly Fxp1AnyShape[]
      | readonly [
          { x: number; y: number; z?: number },
          { x: number; y: number; z: number; w: number } | number,
          Fxp1ColliderDesc,
        ][],
    positions?: readonly { x: number; y: number; z?: number }[],
    rotations?: readonly ({ x: number; y: number; z: number; w: number } | number)[],
  ): Fxp1ColliderDesc {
    if (positions !== undefined && rotations !== undefined) {
      return new Fxp1ColliderDesc(
        new Fxp1Compound(
          [...(shapesOrPairs as readonly Fxp1AnyShape[])],
          positions.map(normVec3),
          rotations.map(normQuat),
        ),
      );
    }
    const tuples = shapesOrPairs as readonly [
      { x: number; y: number; z?: number },
      { x: number; y: number; z: number; w: number } | number,
      Fxp1ColliderDesc,
    ][];
    return new Fxp1ColliderDesc(
      new Fxp1Compound(
        tuples.map((t) => t[2].shape),
        tuples.map((t) => normVec3(t[0])),
        tuples.map((t) => normQuat(t[1])),
      ),
    );
  }
  static sharedShape(
    geometry: number,
    scale?: { x: number; y: number; z?: number },
  ): Fxp1ColliderDesc {
    return new Fxp1ColliderDesc(new Fxp1SharedShape(geometry, scale));
  }

  setTranslation(xOrVec: number | { x: number; y: number; z?: number }, y = 0, z = 0): this {
    this.translation = typeof xOrVec === 'number' ? { x: xOrVec, y, z } : normVec3(xOrVec);
    return this;
  }
  setRotation(rot: { x: number; y: number; z: number; w: number } | number): this {
    this.rotation = normQuat(rot);
    return this;
  }
  setSensor(isSensor: boolean): this {
    this.isSensor = isSensor;
    return this;
  }
  setFriction(friction: number): this {
    this.friction = friction;
    return this;
  }
  setFrictionCombineRule(rule: number): this {
    this.frictionCombineRule = rule;
    return this;
  }
  setRestitution(restitution: number): this {
    this.restitution = restitution;
    return this;
  }
  setRestitutionCombineRule(rule: number): this {
    this.restitutionCombineRule = rule;
    return this;
  }
  setDensity(density: number): this {
    this.density = density;
    this.massPropsMode = 'density';
    return this;
  }
  setMass(mass: number): this {
    this.explicitMass = mass;
    this.density = 0;
    this.massPropsMode = 'mass';
    return this;
  }
  setMassProperties(
    mass: number,
    centerOfMass: { x: number; y: number; z?: number },
    principalAngularInertia: { x: number; y: number; z?: number } | number,
    angularInertiaLocalFrame?: { x: number; y: number; z: number; w: number },
  ): this {
    this.explicitMass = mass;
    this.explicitCom = normVec3(centerOfMass);
    this.explicitInertia =
      typeof principalAngularInertia === 'number'
        ? { x: 0, y: 0, z: principalAngularInertia }
        : normVec3(principalAngularInertia);
    this.explicitInertiaFrame = normQuat(angularInertiaLocalFrame);
    this.density = 0;
    this.massPropsMode = 'explicit';
    return this;
  }
  setCollisionGroups(groups: number): this {
    this.collisionGroups = groups >>> 0;
    return this;
  }
  setSolverGroups(groups: number): this {
    this.solverGroups = groups >>> 0;
    return this;
  }
  setActiveEvents(events: number): this {
    this.activeEvents = events;
    return this;
  }
  setActiveHooks(hooks: number): this {
    this.activeHooks = hooks;
    return this;
  }
  setActiveCollisionTypes(types: number): this {
    this.activeCollisionTypes = types;
    return this;
  }
  setContactSkin(skin: number): this {
    this.contactSkin = skin;
    return this;
  }
  setContactForceEventThreshold(threshold: number): this {
    this.contactForceEventThreshold = threshold;
    return this;
  }
  setEnabled(enabled: boolean): this {
    this.enabled = enabled;
    return this;
  }
}

export class Fxp1JointData {
  jointType: number;
  anchor1: Fxp1Vec3;
  anchor2: Fxp1Vec3;
  frame1: Fxp1Quat = { x: 0, y: 0, z: 0, w: 1 };
  frame2: Fxp1Quat = { x: 0, y: 0, z: 0, w: 1 };
  axis: Fxp1Vec3 = { x: 1, y: 0, z: 0 };
  axis1: Fxp1Vec3 | undefined;
  axis2: Fxp1Vec3 | undefined;
  axesMask = 0;
  limitsEnabled = false;
  limits: [number, number] = [0, 0];
  length = 0;
  stiffness = 0;
  damping = 0;
  motorMode: 0 | 1 | 2 = 0; // 0=none, 1=velocity, 2=position
  motorTarget = 0;
  motorStiffness = 0;
  motorDamping = 0;
  motorMaxForce = 0;
  motorModel: number = Fxp1MotorModel.AccelerationBased;

  private constructor(
    jointType: number,
    anchor1: { x: number; y: number; z?: number },
    anchor2: { x: number; y: number; z?: number },
  ) {
    this.jointType = jointType;
    this.anchor1 = normVec3(anchor1);
    this.anchor2 = normVec3(anchor2);
  }

  static fixed(
    anchor1: { x: number; y: number; z?: number },
    frame1: { x: number; y: number; z: number; w: number } | number,
    anchor2: { x: number; y: number; z?: number },
    frame2: { x: number; y: number; z: number; w: number } | number,
  ): Fxp1JointData {
    const d = new Fxp1JointData(Fxp1JointType.Fixed, anchor1, anchor2);
    d.frame1 = normQuat(frame1);
    d.frame2 = normQuat(frame2);
    return d;
  }
  static revolute(
    anchor1: { x: number; y: number; z?: number },
    anchor2: { x: number; y: number; z?: number },
    axis?: { x: number; y: number; z?: number },
  ): Fxp1JointData {
    const d = new Fxp1JointData(Fxp1JointType.Revolute, anchor1, anchor2);
    d.axis = axis ? normVec3(axis) : { x: 0, y: 0, z: 1 };
    return d;
  }
  static revoluteWithAxes(
    anchor1: { x: number; y: number; z?: number },
    anchor2: { x: number; y: number; z?: number },
    axis1: { x: number; y: number; z?: number },
    axis2: { x: number; y: number; z?: number },
  ): Fxp1JointData {
    const d = new Fxp1JointData(Fxp1JointType.Revolute, anchor1, anchor2);
    const a1 = normVec3(axis1);
    d.axis = a1;
    d.axis1 = a1;
    d.axis2 = normVec3(axis2);
    return d;
  }
  static generic(
    anchor1: { x: number; y: number; z?: number },
    anchor2: { x: number; y: number; z?: number },
    axis: { x: number; y: number; z?: number },
    axesMask: number,
  ): Fxp1JointData {
    const d = new Fxp1JointData(Fxp1JointType.Generic, anchor1, anchor2);
    d.axis = normVec3(axis);
    d.axesMask = axesMask >>> 0;
    return d;
  }
  static prismatic(
    anchor1: { x: number; y: number; z?: number },
    anchor2: { x: number; y: number; z?: number },
    axis: { x: number; y: number; z?: number },
    limits?: [number, number],
  ): Fxp1JointData {
    const d = new Fxp1JointData(Fxp1JointType.Prismatic, anchor1, anchor2);
    d.axis = normVec3(axis);
    if (limits) {
      d.limitsEnabled = true;
      d.limits = [limits[0], limits[1]];
    }
    return d;
  }
  static spherical(
    anchor1: { x: number; y: number; z?: number },
    anchor2: { x: number; y: number; z?: number },
  ): Fxp1JointData {
    return new Fxp1JointData(Fxp1JointType.Spherical, anchor1, anchor2);
  }
  static rope(
    length: number,
    anchor1: { x: number; y: number; z?: number },
    anchor2: { x: number; y: number; z?: number },
  ): Fxp1JointData {
    const d = new Fxp1JointData(Fxp1JointType.Rope, anchor1, anchor2);
    d.length = length;
    return d;
  }
  static spring(
    restLength: number,
    stiffness: number,
    damping: number,
    anchor1: { x: number; y: number; z?: number },
    anchor2: { x: number; y: number; z?: number },
  ): Fxp1JointData {
    const d = new Fxp1JointData(Fxp1JointType.Spring, anchor1, anchor2);
    d.length = restLength;
    d.stiffness = stiffness;
    d.damping = damping;
    return d;
  }
}

export class Fxp1EventQueue {
  readonly autoDrain: boolean;
  private colBuf = new Int32Array(256 * 3);
  private colCount = 0;
  private forceIds = new Uint32Array(64 * 2);
  private forceVals = new Float32Array(64 * 2);
  private forceCount = 0;

  constructor(autoDrain = true) {
    this.autoDrain = autoDrain;
  }

  pushCollision(h1: number, h2: number, started: boolean): void {
    const idx = this.colCount * 3;
    if (idx + 3 > this.colBuf.length) {
      const next = new Int32Array(this.colBuf.length * 2);
      next.set(this.colBuf);
      this.colBuf = next;
    }
    this.colBuf[idx] = h1 | 0;
    this.colBuf[idx + 1] = h2 | 0;
    this.colBuf[idx + 2] = started ? 1 : 0;
    this.colCount += 1;
  }

  pushContactForce(c1: number, c2: number, totalForceMag: number, maxForceMag: number): void {
    const idx = this.forceCount * 2;
    if (idx + 2 > this.forceIds.length) {
      const nextIds = new Uint32Array(this.forceIds.length * 2);
      nextIds.set(this.forceIds);
      this.forceIds = nextIds;
      const nextVals = new Float32Array(this.forceVals.length * 2);
      nextVals.set(this.forceVals);
      this.forceVals = nextVals;
    }
    this.forceIds[idx] = c1 >>> 0;
    this.forceIds[idx + 1] = c2 >>> 0;
    this.forceVals[idx] = totalForceMag;
    this.forceVals[idx + 1] = maxForceMag;
    this.forceCount += 1;
  }

  drainCollisionEvents(cb: (handle1: number, handle2: number, started: boolean) => void): void {
    const n = this.colCount;
    const buf = this.colBuf;
    this.colCount = 0;
    for (let i = 0; i < n; i++) {
      const b = i * 3;
      cb(buf[b] as number, buf[b + 1] as number, (buf[b + 2] as number) !== 0);
    }
  }

  drainContactForceEvents(
    cb: (event: {
      collider1(): number;
      collider2(): number;
      totalForceMagnitude(): number;
      maxForceMagnitude(): number;
    }) => void,
  ): void {
    const n = this.forceCount;
    const ids = this.forceIds;
    const vals = this.forceVals;
    this.forceCount = 0;
    let cur = 0;
    const proxy = {
      collider1: () => ids[cur] as number,
      collider2: () => ids[cur + 1] as number,
      totalForceMagnitude: () => vals[cur] as number,
      maxForceMagnitude: () => vals[cur + 1] as number,
    };
    for (let i = 0; i < n; i++) {
      cur = i * 2;
      cb(proxy);
    }
  }

  clear(): void {
    this.colCount = 0;
    this.forceCount = 0;
  }

  free(): void {
    this.clear();
  }
}
