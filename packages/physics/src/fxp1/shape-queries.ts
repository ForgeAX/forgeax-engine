// Direct Parry QOP_SHAPE_QUERY (19) execution and live collider shape reconstruction.

import { FXPQ_OP, type Fxp1StreamEncoder, type FxqrResponseReader } from '../fxp1-binary.js';
import {
  type Fxp1AnyShape,
  Fxp1Ball,
  Fxp1Capsule,
  Fxp1Compound,
  Fxp1Cone,
  Fxp1ConvexPolyhedron,
  Fxp1Cuboid,
  Fxp1Cylinder,
  Fxp1HalfSpace,
  Fxp1Heightfield,
  type Fxp1Quat,
  Fxp1RoundCone,
  Fxp1RoundConvexPolyhedron,
  Fxp1RoundCuboid,
  Fxp1RoundCylinder,
  Fxp1Segment,
  Fxp1Triangle,
  Fxp1TriMesh,
  type Fxp1Vec3,
  Fxp1Voxels,
  normUnitQuat,
} from './shapes-and-descs.js';
import { encodeShapePayload } from './wire-codec.js';

const FXQR_PAYLOAD = 24;

export interface ShapeQueryHost {
  readonly dim: 2 | 3;
  readonly queryEncoder: Fxp1StreamEncoder;
  execQueryStream(bytes: Uint8Array): FxqrResponseReader;
}

export type ShapeOperand =
  | { readonly kind: 'collider'; readonly handle: number }
  | {
      readonly kind: 'inline';
      readonly shape: Fxp1AnyShape;
      readonly pos: Fxp1Vec3;
      readonly rot: Fxp1Quat;
    };

function writeOperand(enc: Fxp1StreamEncoder, op: ShapeOperand, dim: 2 | 3): void {
  if (op.kind === 'collider') {
    enc.putU32(0);
    enc.putU32(op.handle >>> 0);
  } else {
    enc.putU32(1);
    enc.putF32x3(op.pos.x, op.pos.y, op.pos.z);
    const q = normUnitQuat(op.rot);
    enc.putF32x4(q.x, q.y, q.z, q.w);
    encodeShapePayload(enc, op.shape, dim);
  }
}

export function runShapeCastRay(
  host: ShapeQueryHost,
  op1: ShapeOperand,
  orig: Fxp1Vec3,
  dir: Fxp1Vec3,
  maxToi: number,
  solid: boolean,
): {
  timeOfImpact: number;
  normal: Fxp1Vec3;
  featureType: number;
  featureId: number | undefined;
} | null {
  const enc = host.queryEncoder;
  enc.reset(0);
  const hdr = enc.beginRecord(FXPQ_OP.SHAPE_QUERY);
  enc.putU32(1);
  writeOperand(enc, op1, host.dim);
  enc.putF32x3(orig.x, orig.y, orig.z);
  enc.putF32x3(dir.x, dir.y, dir.z);
  enc.putF32(maxToi);
  enc.putU32(solid ? 1 : 0);
  enc.endRecord(hdr);
  const v = host.execQueryStream(enc.finish()).view;
  const p = FXQR_PAYLOAD;
  if (v.getUint32(p, true) === 0) return null;
  const timeOfImpact = v.getFloat32(p + 4, true);
  const normal = {
    x: v.getFloat32(p + 8, true),
    y: v.getFloat32(p + 12, true),
    z: v.getFloat32(p + 16, true),
  };
  const featureType = v.getUint32(p + 20, true);
  const rawFid = v.getUint32(p + 24, true);
  return {
    timeOfImpact,
    normal,
    featureType,
    featureId: rawFid === 0xffffffff ? undefined : rawFid,
  };
}

export function runShapeProjectPoint(
  host: ShapeQueryHost,
  op1: ShapeOperand,
  pt: Fxp1Vec3,
  solid: boolean,
): { point: Fxp1Vec3; isInside: boolean } {
  const enc = host.queryEncoder;
  enc.reset(0);
  const hdr = enc.beginRecord(FXPQ_OP.SHAPE_QUERY);
  enc.putU32(2);
  writeOperand(enc, op1, host.dim);
  enc.putF32x3(pt.x, pt.y, pt.z);
  enc.putU32(solid ? 1 : 0);
  enc.endRecord(hdr);
  const v = host.execQueryStream(enc.finish()).view;
  const p = FXQR_PAYLOAD;
  if (v.getUint32(p, true) === 0) return { point: { ...pt }, isInside: false };
  return {
    point: {
      x: v.getFloat32(p + 4, true),
      y: v.getFloat32(p + 8, true),
      z: v.getFloat32(p + 12, true),
    },
    isInside: v.getUint32(p + 16, true) !== 0,
  };
}

export function runShapeContainsPoint(
  host: ShapeQueryHost,
  op1: ShapeOperand,
  pt: Fxp1Vec3,
): boolean {
  const enc = host.queryEncoder;
  enc.reset(0);
  const hdr = enc.beginRecord(FXPQ_OP.SHAPE_QUERY);
  enc.putU32(3);
  writeOperand(enc, op1, host.dim);
  enc.putF32x3(pt.x, pt.y, pt.z);
  enc.endRecord(hdr);
  return host.execQueryStream(enc.finish()).view.getUint32(FXQR_PAYLOAD, true) !== 0;
}

export function runShapeIntersectsRay(
  host: ShapeQueryHost,
  op1: ShapeOperand,
  orig: Fxp1Vec3,
  dir: Fxp1Vec3,
  maxToi: number,
): boolean {
  const enc = host.queryEncoder;
  enc.reset(0);
  const hdr = enc.beginRecord(FXPQ_OP.SHAPE_QUERY);
  enc.putU32(4);
  writeOperand(enc, op1, host.dim);
  enc.putF32x3(orig.x, orig.y, orig.z);
  enc.putF32x3(dir.x, dir.y, dir.z);
  enc.putF32(maxToi);
  enc.endRecord(hdr);
  return host.execQueryStream(enc.finish()).view.getUint32(FXQR_PAYLOAD, true) !== 0;
}

export function runShapeIntersectsShape(
  host: ShapeQueryHost,
  op1: ShapeOperand,
  op2: ShapeOperand,
): boolean {
  const enc = host.queryEncoder;
  enc.reset(0);
  const hdr = enc.beginRecord(FXPQ_OP.SHAPE_QUERY);
  enc.putU32(5);
  writeOperand(enc, op1, host.dim);
  writeOperand(enc, op2, host.dim);
  enc.endRecord(hdr);
  return host.execQueryStream(enc.finish()).view.getUint32(FXQR_PAYLOAD, true) !== 0;
}

export function runShapeContactShape(
  host: ShapeQueryHost,
  op1: ShapeOperand,
  op2: ShapeOperand,
  prediction: number,
): {
  distance: number;
  point1: Fxp1Vec3;
  point2: Fxp1Vec3;
  normal1: Fxp1Vec3;
  normal2: Fxp1Vec3;
} | null {
  const enc = host.queryEncoder;
  enc.reset(0);
  const hdr = enc.beginRecord(FXPQ_OP.SHAPE_QUERY);
  enc.putU32(6);
  writeOperand(enc, op1, host.dim);
  writeOperand(enc, op2, host.dim);
  enc.putF32(prediction);
  enc.endRecord(hdr);
  const v = host.execQueryStream(enc.finish()).view;
  const p = FXQR_PAYLOAD;
  if (v.getUint32(p, true) === 0) return null;
  return {
    distance: v.getFloat32(p + 4, true),
    point1: {
      x: v.getFloat32(p + 8, true),
      y: v.getFloat32(p + 12, true),
      z: v.getFloat32(p + 16, true),
    },
    point2: {
      x: v.getFloat32(p + 20, true),
      y: v.getFloat32(p + 24, true),
      z: v.getFloat32(p + 28, true),
    },
    normal1: {
      x: v.getFloat32(p + 32, true),
      y: v.getFloat32(p + 36, true),
      z: v.getFloat32(p + 40, true),
    },
    normal2: {
      x: v.getFloat32(p + 44, true),
      y: v.getFloat32(p + 48, true),
      z: v.getFloat32(p + 52, true),
    },
  };
}

export function runShapeCastShape(
  host: ShapeQueryHost,
  op1: ShapeOperand,
  vel1: Fxp1Vec3,
  op2: ShapeOperand,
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
} | null {
  const enc = host.queryEncoder;
  enc.reset(0);
  const hdr = enc.beginRecord(FXPQ_OP.SHAPE_QUERY);
  enc.putU32(7);
  writeOperand(enc, op1, host.dim);
  enc.putF32x3(vel1.x, vel1.y, vel1.z);
  writeOperand(enc, op2, host.dim);
  enc.putF32x3(vel2.x, vel2.y, vel2.z);
  enc.putF32(targetDist);
  enc.putF32(maxToi);
  enc.putU32(stopAtPen ? 1 : 0);
  enc.endRecord(hdr);
  const v = host.execQueryStream(enc.finish()).view;
  const p = FXQR_PAYLOAD;
  if (v.getUint32(p, true) === 0) return null;
  return {
    time_of_impact: v.getFloat32(p + 4, true),
    witness1: {
      x: v.getFloat32(p + 8, true),
      y: v.getFloat32(p + 12, true),
      z: v.getFloat32(p + 16, true),
    },
    witness2: {
      x: v.getFloat32(p + 20, true),
      y: v.getFloat32(p + 24, true),
      z: v.getFloat32(p + 28, true),
    },
    normal1: {
      x: v.getFloat32(p + 32, true),
      y: v.getFloat32(p + 36, true),
      z: v.getFloat32(p + 40, true),
    },
    normal2: {
      x: v.getFloat32(p + 44, true),
      y: v.getFloat32(p + 48, true),
      z: v.getFloat32(p + 52, true),
    },
  };
}

function decodeVerticesAndTris(
  v: DataView,
  start: number,
): {
  vertices: Float32Array;
  indices: Uint32Array;
  next: number;
} {
  let p = start;
  const vc = v.getUint32(p, true);
  p += 4;
  const vertices = new Float32Array(vc * 3);
  for (let i = 0; i < vc * 3; i++) {
    vertices[i] = v.getFloat32(p, true);
    p += 4;
  }
  const tc = v.getUint32(p, true);
  p += 4;
  const indices = new Uint32Array(tc * 3);
  for (let i = 0; i < tc * 3; i++) {
    indices[i] = v.getUint32(p, true);
    p += 4;
  }
  return { vertices, indices, next: p };
}

function decodeComplexShape3D(
  st: number,
  v: DataView,
  start: number,
): { shape: Fxp1AnyShape; next: number } {
  let p = start;
  switch (st) {
    case 6: {
      const flags = v.getUint32(p, true);
      const mesh = decodeVerticesAndTris(v, p + 4);
      return { shape: new Fxp1TriMesh(mesh.vertices, mesh.indices, flags), next: mesh.next };
    }
    case 7: {
      const nrows = v.getUint32(p, true);
      const ncols = v.getUint32(p + 4, true);
      const hlen = v.getUint32(p + 8, true);
      p += 12;
      const heights = new Float32Array(hlen);
      for (let i = 0; i < hlen; i++) {
        heights[i] = v.getFloat32(p, true);
        p += 4;
      }
      const scale = {
        x: v.getFloat32(p, true),
        y: v.getFloat32(p + 4, true),
        z: v.getFloat32(p + 8, true),
      };
      const flags = v.getUint32(p + 12, true);
      return {
        shape: new Fxp1Heightfield(nrows - 1, ncols - 1, heights, scale, flags),
        next: p + 16,
      };
    }
    case 8: {
      const count = v.getUint32(p, true);
      p += 4;
      const shapes: Fxp1AnyShape[] = [];
      const positions: Fxp1Vec3[] = [];
      const rotations: Fxp1Quat[] = [];
      for (let i = 0; i < count; i++) {
        positions.push({
          x: v.getFloat32(p, true),
          y: v.getFloat32(p + 4, true),
          z: v.getFloat32(p + 8, true),
        });
        rotations.push({
          x: v.getFloat32(p + 12, true),
          y: v.getFloat32(p + 16, true),
          z: v.getFloat32(p + 20, true),
          w: v.getFloat32(p + 24, true),
        });
        const child = decodeShapeTree3D(v, p + 28);
        shapes.push(child.shape);
        p = child.next;
      }
      return { shape: new Fxp1Compound(shapes, positions, rotations), next: p };
    }
    case 9: {
      const hull = decodeVerticesAndTris(v, p);
      return { shape: new Fxp1ConvexPolyhedron(hull.vertices, hull.indices), next: hull.next };
    }
    case 16: {
      const br = v.getFloat32(p, true);
      const hull = decodeVerticesAndTris(v, p + 4);
      return {
        shape: new Fxp1RoundConvexPolyhedron(hull.vertices, hull.indices, br),
        next: hull.next,
      };
    }
    case 17:
      return {
        shape: new Fxp1HalfSpace({
          x: v.getFloat32(p, true),
          y: v.getFloat32(p + 4, true),
          z: v.getFloat32(p + 8, true),
        }),
        next: p + 12,
      };
    case 18: {
      const vs = {
        x: v.getFloat32(p, true),
        y: v.getFloat32(p + 4, true),
        z: v.getFloat32(p + 8, true),
      };
      const count = v.getUint32(p + 12, true);
      p += 16;
      const coords = new Int32Array(count * 3);
      for (let i = 0; i < count * 3; i++) {
        coords[i] = v.getInt32(p, true);
        p += 4;
      }
      return { shape: new Fxp1Voxels(coords, vs), next: p };
    }
    default:
      return { shape: new Fxp1Ball(0.5), next: p + 4 };
  }
}

function decodeShapeTree3D(v: DataView, start: number): { shape: Fxp1AnyShape; next: number } {
  const st = v.getUint32(start, true);
  const p = start + 4;
  switch (st) {
    case 0:
      return { shape: new Fxp1Ball(v.getFloat32(p, true)), next: p + 4 };
    case 1:
      return {
        shape: new Fxp1Cuboid(
          v.getFloat32(p, true),
          v.getFloat32(p + 4, true),
          v.getFloat32(p + 8, true),
        ),
        next: p + 12,
      };
    case 2: {
      const hh =
        Math.hypot(
          v.getFloat32(p + 12, true) - v.getFloat32(p, true),
          v.getFloat32(p + 16, true) - v.getFloat32(p + 4, true),
          v.getFloat32(p + 20, true) - v.getFloat32(p + 8, true),
        ) * 0.5;
      return { shape: new Fxp1Capsule(hh, v.getFloat32(p + 24, true)), next: p + 28 };
    }
    case 3:
      return {
        shape: new Fxp1Segment(
          { x: v.getFloat32(p, true), y: v.getFloat32(p + 4, true), z: v.getFloat32(p + 8, true) },
          {
            x: v.getFloat32(p + 12, true),
            y: v.getFloat32(p + 16, true),
            z: v.getFloat32(p + 20, true),
          },
        ),
        next: p + 24,
      };
    case 5:
      return {
        shape: new Fxp1Triangle(
          { x: v.getFloat32(p, true), y: v.getFloat32(p + 4, true), z: v.getFloat32(p + 8, true) },
          {
            x: v.getFloat32(p + 12, true),
            y: v.getFloat32(p + 16, true),
            z: v.getFloat32(p + 20, true),
          },
          {
            x: v.getFloat32(p + 24, true),
            y: v.getFloat32(p + 28, true),
            z: v.getFloat32(p + 32, true),
          },
        ),
        next: p + 36,
      };
    case 10:
      return {
        shape: new Fxp1Cylinder(v.getFloat32(p, true), v.getFloat32(p + 4, true)),
        next: p + 8,
      };
    case 11:
      return { shape: new Fxp1Cone(v.getFloat32(p, true), v.getFloat32(p + 4, true)), next: p + 8 };
    case 12:
      return {
        shape: new Fxp1RoundCuboid(
          v.getFloat32(p, true),
          v.getFloat32(p + 4, true),
          v.getFloat32(p + 8, true),
          v.getFloat32(p + 12, true),
        ),
        next: p + 16,
      };
    case 14:
      return {
        shape: new Fxp1RoundCylinder(
          v.getFloat32(p, true),
          v.getFloat32(p + 4, true),
          v.getFloat32(p + 8, true),
        ),
        next: p + 12,
      };
    case 15:
      return {
        shape: new Fxp1RoundCone(
          v.getFloat32(p, true),
          v.getFloat32(p + 4, true),
          v.getFloat32(p + 8, true),
        ),
        next: p + 12,
      };
    default:
      return decodeComplexShape3D(st, v, p);
  }
}
export function reconstructColliderShapeFromRust(
  host: ShapeQueryHost,
  colliderHandle: number,
): Fxp1AnyShape | undefined {
  if (host.dim !== 3) return undefined;
  const enc = host.queryEncoder;
  enc.reset(0);
  const hdr = enc.beginRecord(FXPQ_OP.SHAPE_QUERY);
  enc.putU32(8);
  enc.putU32(0);
  enc.putU32(colliderHandle >>> 0);
  enc.endRecord(hdr);
  const v = host.execQueryStream(enc.finish()).view;
  if (v.getUint32(FXQR_PAYLOAD, true) === 0) return undefined;
  return decodeShapeTree3D(v, FXQR_PAYLOAD + 4).shape;
}
