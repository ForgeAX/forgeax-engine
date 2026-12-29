// Zero-allocation FXQR binary query decoders and NarrowPhase adapter for Fxp1World.

import type { Fxp1StreamEncoder, FxqrResponseReader } from '../fxp1-binary.js';
import type { Fxp1CharacterController, Fxp1Collider, Fxp1RigidBody } from './entities.js';
import type { Fxp1AnyShape, Fxp1Quat, Fxp1Vec3 } from './shapes-and-descs.js';
import {
  encodeQueryBodyContactPairs,
  encodeQueryCastShape,
  encodeQueryClosestPoint,
  encodeQueryContactPairManifolds,
  encodeQueryCurrentContacts,
  encodeQueryDebugLines,
  encodeQueryIntersectionPair,
  encodeQueryKccMove,
  encodeQueryOverlapShape,
  encodeQueryPointProjection,
  encodeQueryRaycast,
  encodeQueryReadBodyState,
  encodeQuerySoftBodyOp,
  encodeQueryStaticParticipation,
  encodeQuerySweepSphereAll,
} from './wire-codec.js';
import type { BodyDynamicsSyncSnapshot, KccMoveResult } from './world-types.js';

const FXQR_FIRST_PAYLOAD_OFFSET = 24; // 16B FXQR header + 8B record header (u16 qop, u16 flags, u32 len)

export interface DecodedSolverPoint {
  worldPt: Fxp1Vec3;
  hasPreSolveVel: boolean;
  awakeDynamic: boolean;
  bodyVel: Fxp1Vec3;
  otherVel: Fxp1Vec3;
  impulse: number;
}

export interface DecodedContactManifold {
  otherBodyHandle: number;
  normal: Fxp1Vec3;
  awakeDynamic: boolean;
  totalImpulse: number;
  points: DecodedSolverPoint[];
}

export interface QueryWorldContext {
  readonly dim: 3;
  readonly queryEncoder: Fxp1StreamEncoder;
  readonly queryReader: FxqrResponseReader;
  execQueryStream(bytes: Uint8Array): FxqrResponseReader;
  getBody(handle: number): Fxp1RigidBody | null;
  getCollider(handle: number): Fxp1Collider | null;
  forEachCollider(cb: (col: Fxp1Collider) => void): void;
  applyPushedBodyVelocity?(
    bodyHandle: number,
    lx: number,
    ly: number,
    lz: number,
    ax: number,
    ay: number,
    az: number,
  ): void;
  collectExcludedBodies(
    excludeCollider?: Fxp1Collider | null,
    excludeRigidBody?: Fxp1RigidBody | null,
    filterPredicate?: (col: Fxp1Collider) => boolean,
  ): { excludedBodies: number[]; postFilterByPredicate: boolean };
}

export function decodeCurrentContactsPayload(
  view: DataView,
  startOffset = FXQR_FIRST_PAYLOAD_OFFSET,
): {
  fixedStep: number;
  dt: number;
  manifolds: DecodedContactManifold[];
} {
  let p = startOffset;
  const stepLo = view.getUint32(p, true);
  const stepHi = view.getUint32(p + 4, true);
  const dt = view.getFloat32(p + 8, true);
  const mCount = view.getUint32(p + 12, true);
  p += 16;
  const manifolds: DecodedContactManifold[] = [];
  for (let m = 0; m < mCount; m++) {
    const otherBodyHandle = view.getUint32(p, true);
    const scLen = view.getUint32(p + 4, true);
    const nx = view.getFloat32(p + 8, true);
    const ny = view.getFloat32(p + 12, true);
    const nz = view.getFloat32(p + 16, true);
    const awakeDynamic = view.getUint32(p + 20, true) !== 0;
    const totalImpulse = view.getFloat32(p + 24, true);
    p += 28;
    const points: DecodedSolverPoint[] = new Array(scLen);
    for (let i = 0; i < scLen; i++) {
      const wx = view.getFloat32(p, true);
      const wy = view.getFloat32(p + 4, true);
      const wz = view.getFloat32(p + 8, true);
      const pflags = view.getUint32(p + 12, true);
      const bvx = view.getFloat32(p + 16, true);
      const bvy = view.getFloat32(p + 20, true);
      const bvz = view.getFloat32(p + 24, true);
      const ovx = view.getFloat32(p + 28, true);
      const ovy = view.getFloat32(p + 32, true);
      const ovz = view.getFloat32(p + 36, true);
      const imp = view.getFloat32(p + 40, true);
      p += 44;
      points[i] = {
        worldPt: { x: wx, y: wy, z: wz },
        hasPreSolveVel: (pflags & 1) !== 0,
        awakeDynamic: (pflags & 2) !== 0,
        bodyVel: { x: bvx, y: bvy, z: bvz },
        otherVel: { x: ovx, y: ovy, z: ovz },
        impulse: imp,
      };
    }
    manifolds.push({
      otherBodyHandle,
      normal: { x: nx, y: ny, z: nz },
      awakeDynamic,
      totalImpulse,
      points,
    });
  }
  return {
    fixedStep: stepHi * 0x100000000 + stepLo,
    dt,
    manifolds,
  };
}

export class Fxp1NarrowPhase {
  private readonly ctx: QueryWorldContext;
  private cachedStepEpoch = -1;
  private readonly cachedBodyContacts = new Map<number, DecodedContactManifold[]>();

  constructor(ctx: QueryWorldContext) {
    this.ctx = ctx;
  }

  invalidateCache(epoch: number): void {
    if (this.cachedStepEpoch !== epoch) {
      this.cachedStepEpoch = epoch;
      if (this.cachedBodyContacts.size > 0) this.cachedBodyContacts.clear();
    }
  }

  queryBodyContacts(
    bodyHandle: number,
    normalFilter?: { direction: Fxp1Vec3; minDot: number },
  ): DecodedContactManifold[] {
    if (!normalFilter) {
      const hit = this.cachedBodyContacts.get(bodyHandle);
      if (hit) return hit;
    }
    const enc = this.ctx.queryEncoder;
    enc.reset(0);
    encodeQueryCurrentContacts(enc, bodyHandle, normalFilter);
    const reader = this.ctx.execQueryStream(enc.finish());
    const decoded = decodeCurrentContactsPayload(reader.view).manifolds;
    if (!normalFilter) {
      this.cachedBodyContacts.set(bodyHandle, decoded);
    }
    return decoded;
  }

  bodyContactPairs(
    _bodies: unknown,
    _colliders: unknown,
    bodyHandle: number,
    filterMask?: number,
    direction?: Fxp1Vec3,
    minimumDot = 0,
  ): Float64Array {
    const enc = this.ctx.queryEncoder;
    enc.reset(0);
    encodeQueryBodyContactPairs(enc, bodyHandle, filterMask, direction, minimumDot);
    const v = this.ctx.execQueryStream(enc.finish()).view;
    let p = FXQR_FIRST_PAYLOAD_OFFSET;
    const count = v.getUint32(p, true);
    p += 4;
    const out = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = v.getFloat64(p, true);
      p += 8;
    }
    return out;
  }

  contactPair(
    colliderHandle1: number,
    colliderHandle2: number,
    _bodiesOrFn: unknown,
    maybeFn?: (manifold: unknown, flipped: boolean) => void,
    solver = false,
  ): void {
    const fn = (typeof _bodiesOrFn === 'function' ? _bodiesOrFn : maybeFn) as
      | ((manifold: unknown, flipped: boolean) => void)
      | undefined;
    if (!fn) return;
    const enc = this.ctx.queryEncoder;
    enc.reset(0);
    encodeQueryContactPairManifolds(enc, colliderHandle1, colliderHandle2, solver);
    const v = this.ctx.execQueryStream(enc.finish()).view;
    let p = FXQR_FIRST_PAYLOAD_OFFSET;
    if (v.getUint32(p, true) === 0) return;
    const flipped = v.getUint32(p + 4, true) !== 0;
    const mCount = v.getUint32(p + 8, true);
    p += 12;
    for (let m = 0; m < mCount; m++) {
      const normal = {
        x: v.getFloat32(p, true),
        y: v.getFloat32(p + 4, true),
        z: v.getFloat32(p + 8, true),
      };
      const localN1 = {
        x: v.getFloat32(p + 12, true),
        y: v.getFloat32(p + 16, true),
        z: v.getFloat32(p + 20, true),
      };
      const localN2 = {
        x: v.getFloat32(p + 24, true),
        y: v.getFloat32(p + 28, true),
        z: v.getFloat32(p + 32, true),
      };
      const ptCount = v.getUint32(p + 36, true);
      p += 40;
      const contacts: Array<{ lp1: Fxp1Vec3; lp2: Fxp1Vec3; dist: number; impulse: number }> = [];
      for (let i = 0; i < ptCount; i++) {
        contacts.push({
          lp1: {
            x: v.getFloat32(p, true),
            y: v.getFloat32(p + 4, true),
            z: v.getFloat32(p + 8, true),
          },
          lp2: {
            x: v.getFloat32(p + 12, true),
            y: v.getFloat32(p + 16, true),
            z: v.getFloat32(p + 20, true),
          },
          dist: v.getFloat32(p + 24, true),
          impulse: v.getFloat32(p + 28, true),
        });
        p += 32;
      }
      const scCount = v.getUint32(p, true);
      p += 4;
      const solverPts: Array<{
        pt: Fxp1Vec3;
        dist: number;
        impulse: number;
        hasVel: boolean;
        v1: Fxp1Vec3;
        v2: Fxp1Vec3;
      }> = [];
      for (let i = 0; i < scCount; i++) {
        const pt = {
          x: v.getFloat32(p, true),
          y: v.getFloat32(p + 4, true),
          z: v.getFloat32(p + 8, true),
        };
        const dist = v.getFloat32(p + 12, true);
        const impulse = v.getFloat32(p + 16, true);
        const hasVel = v.getUint32(p + 20, true) !== 0;
        const v1 = {
          x: v.getFloat32(p + 24, true),
          y: v.getFloat32(p + 28, true),
          z: v.getFloat32(p + 32, true),
        };
        const v2 = {
          x: v.getFloat32(p + 36, true),
          y: v.getFloat32(p + 40, true),
          z: v.getFloat32(p + 44, true),
        };
        p += 48;
        solverPts.push({ pt, dist, impulse, hasVel, v1, v2 });
      }
      const proxy = {
        normal: () => ({ ...normal }),
        localNormal1: () => ({ ...localN1 }),
        localNormal2: () => ({ ...localN2 }),
        numContacts: () => contacts.length,
        localContactPoint1: (i: number) => ({ ...(contacts[i]?.lp1 ?? { x: 0, y: 0, z: 0 }) }),
        localContactPoint2: (i: number) => ({ ...(contacts[i]?.lp2 ?? { x: 0, y: 0, z: 0 }) }),
        contactDist: (i: number) => contacts[i]?.dist ?? 0,
        contactImpulse: (i: number) => contacts[i]?.impulse ?? 0,
        numSolverContacts: () => solverPts.length,
        solverContactPoint: (i: number) => ({ ...(solverPts[i]?.pt ?? { x: 0, y: 0, z: 0 }) }),
        solverContactDist: (i: number) => solverPts[i]?.dist ?? 0,
        solverContactImpulse: (i: number) => solverPts[i]?.impulse ?? 0,
        solverContactVelocity: (i: number, firstSide: boolean) => {
          const sp = solverPts[i];
          if (!sp?.hasVel) return null;
          return firstSide ? { ...sp.v1 } : { ...sp.v2 };
        },
      };
      fn(proxy, flipped);
    }
  }

  contactPairHasSolverContact(
    colliderHandle1: number,
    colliderHandle2: number,
    maxManifolds = 4096,
    direction?: Fxp1Vec3,
    minimumDot = 0,
  ): { manifoldCount: number; touching: boolean } {
    let manifoldCount = 0;
    let touching = false;
    this.contactPair(
      colliderHandle1,
      colliderHandle2,
      undefined,
      (rawM, flipped) => {
        const m = rawM as { normal(): Fxp1Vec3; numSolverContacts(): number };
        manifoldCount += 1;
        if (m.numSolverContacts() === 0) return;
        if (direction !== undefined) {
          const n = m.normal();
          const sign = flipped ? -1 : 1;
          const dot = sign * (n.x * direction.x + n.y * direction.y + n.z * direction.z);
          if (!(dot > minimumDot)) return;
        }
        touching = true;
      },
      true,
    );
    return { manifoldCount, touching: manifoldCount <= maxManifolds && touching };
  }

  intersectionPair(colliderHandle1: number, colliderHandle2: number): boolean {
    const enc = this.ctx.queryEncoder;
    enc.reset(0);
    encodeQueryIntersectionPair(enc, 0, colliderHandle1, colliderHandle2);
    return (
      this.ctx.execQueryStream(enc.finish()).view.getUint32(FXQR_FIRST_PAYLOAD_OFFSET, true) !== 0
    );
  }

  intersectionPairsWith(colliderHandle1: number): number[] {
    const enc = this.ctx.queryEncoder;
    enc.reset(0);
    encodeQueryIntersectionPair(enc, 1, colliderHandle1);
    const v = this.ctx.execQueryStream(enc.finish()).view;
    let p = FXQR_FIRST_PAYLOAD_OFFSET;
    const count = v.getUint32(p, true);
    p += 4;
    const out: number[] = [];
    for (let i = 0; i < count; i++) {
      out.push(v.getUint32(p, true));
      p += 4;
    }
    return out;
  }
}

export function runCastRayRaw(
  ctx: QueryWorldContext,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  maxToi: number,
  solid: boolean,
  filterFlags: number | undefined,
  filterGroups: number | undefined,
  excludedBodies: readonly number[] | undefined,
  singleExcludedBody = -1,
): number | undefined {
  const dirLen = Math.hypot(dx, dy, dz);
  if (!(dirLen > 1e-12)) return undefined;
  const invDir = 1 / dirLen;
  const enc = ctx.queryEncoder;
  enc.reset(0);
  encodeQueryRaycast(
    enc,
    false,
    ox,
    oy,
    oz,
    dx * invDir,
    dy * invDir,
    dz * invDir,
    maxToi * dirLen,
    solid,
    filterFlags,
    filterGroups,
    excludedBodies,
    singleExcludedBody,
  );
  const reader = ctx.execQueryStream(enc.finish());
  const v = reader.view;
  const p = FXQR_FIRST_PAYLOAD_OFFSET;
  if (v.getUint32(p, true) === 0) return undefined;
  const col = ctx.getCollider(v.getUint32(p + 8, true));
  if (!col) return undefined;
  const parent = col.parent();
  return parent ? (parent.userData as number) : 0;
}

export function runCastRayWithExcluded(
  ctx: QueryWorldContext,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  maxToi: number,
  solid: boolean,
  withNormal: boolean,
  filterFlags: number | undefined,
  filterGroups: number | undefined,
  excludedBodies: readonly number[],
): {
  collider: Fxp1Collider;
  timeOfImpact: number;
  toi: number;
  normal: Fxp1Vec3;
} | null {
  const dirLen = Math.hypot(dx, dy, dz);
  if (!(dirLen > 1e-12)) return null;
  const invDir = 1 / dirLen;
  const enc = ctx.queryEncoder;
  enc.reset(0);
  encodeQueryRaycast(
    enc,
    false,
    ox,
    oy,
    oz,
    dx * invDir,
    dy * invDir,
    dz * invDir,
    maxToi * dirLen,
    solid,
    filterFlags,
    filterGroups,
    excludedBodies,
  );
  const reader = ctx.execQueryStream(enc.finish());
  const v = reader.view;
  const p = FXQR_FIRST_PAYLOAD_OFFSET;
  if (v.getUint32(p, true) === 0) return null;
  const ckey = v.getUint32(p + 8, true);
  const col = ctx.getCollider(ckey);
  if (!col) return null;
  const dist = v.getFloat32(p + 12, true);
  const toi = dist * invDir;
  const normal = withNormal
    ? {
        x: v.getFloat32(p + 28, true),
        y: v.getFloat32(p + 32, true),
        z: v.getFloat32(p + 36, true),
      }
    : { x: 0, y: 0, z: 0 };
  return { collider: col, timeOfImpact: toi, toi, normal };
}

export function runCastRay(
  ctx: QueryWorldContext,
  origin: Fxp1Vec3,
  dir: Fxp1Vec3,
  maxToi: number,
  solid: boolean,
  withNormal: boolean,
  filterFlags?: number,
  filterGroups?: number,
  excludeCollider?: Fxp1Collider | null,
  excludeRigidBody?: Fxp1RigidBody | null,
  filterPredicate?: (collider: Fxp1Collider) => boolean,
): {
  collider: Fxp1Collider;
  timeOfImpact: number;
  toi: number;
  normal: Fxp1Vec3;
} | null {
  const { excludedBodies, postFilterByPredicate } = ctx.collectExcludedBodies(
    excludeCollider,
    excludeRigidBody,
    filterPredicate,
  );
  if (postFilterByPredicate || excludeCollider?.parent()) {
    let best: {
      collider: Fxp1Collider;
      timeOfImpact: number;
      toi: number;
      normal: Fxp1Vec3;
    } | null = null;
    runIntersectionsWithRay(
      ctx,
      origin,
      dir,
      maxToi,
      solid,
      (hit) => {
        best = {
          collider: hit.collider,
          timeOfImpact: hit.timeOfImpact,
          toi: hit.toi,
          normal: hit.normal,
        };
        return false;
      },
      filterFlags,
      filterGroups,
      excludeCollider,
      excludeRigidBody,
      filterPredicate,
    );
    return best;
  }
  return runCastRayWithExcluded(
    ctx,
    origin.x,
    origin.y,
    origin.z,
    dir.x,
    dir.y,
    dir.z,
    maxToi,
    solid,
    withNormal,
    filterFlags,
    filterGroups,
    excludedBodies,
  );
}

export function runIntersectionsWithRay(
  ctx: QueryWorldContext,
  origin: Fxp1Vec3,
  dir: Fxp1Vec3,
  maxToi: number,
  solid: boolean,
  callback: (hit: {
    collider: Fxp1Collider;
    timeOfImpact: number;
    toi: number;
    point: Fxp1Vec3;
    normal: Fxp1Vec3;
  }) => boolean,
  filterFlags?: number,
  filterGroups?: number,
  excludeCollider?: Fxp1Collider | null,
  excludeRigidBody?: Fxp1RigidBody | null,
  filterPredicate?: (collider: Fxp1Collider) => boolean,
): void {
  const dirLen = Math.hypot(dir.x, dir.y, dir.z);
  if (!(dirLen > 1e-12)) return;
  const invDir = 1 / dirLen;
  const { excludedBodies } = ctx.collectExcludedBodies(undefined, excludeRigidBody, undefined);
  const enc = ctx.queryEncoder;
  enc.reset(0);
  encodeQueryRaycast(
    enc,
    true,
    origin.x,
    origin.y,
    origin.z,
    dir.x * invDir,
    dir.y * invDir,
    dir.z * invDir,
    maxToi * dirLen,
    solid,
    filterFlags,
    filterGroups,
    excludedBodies,
  );
  const reader = ctx.execQueryStream(enc.finish());
  const v = reader.view;
  let p = FXQR_FIRST_PAYLOAD_OFFSET;
  const count = v.getUint32(p, true);
  p += 4;
  for (let i = 0; i < count; i++) {
    const ckey = v.getUint32(p + 4, true);
    const dist = v.getFloat32(p + 8, true);
    const px = v.getFloat32(p + 12, true);
    const py = v.getFloat32(p + 16, true);
    const pz = v.getFloat32(p + 20, true);
    const nx = v.getFloat32(p + 24, true);
    const ny = v.getFloat32(p + 28, true);
    const nz = v.getFloat32(p + 32, true);
    p += 36;
    if (excludeCollider && ckey === excludeCollider.handle) continue;
    const col = ctx.getCollider(ckey);
    if (!col) continue;
    if (filterPredicate && !filterPredicate(col)) continue;
    const toi = dist * invDir;
    const keepGoing = callback({
      collider: col,
      timeOfImpact: toi,
      toi,
      point: { x: px, y: py, z: pz },
      normal: { x: nx, y: ny, z: nz },
    });
    if (keepGoing === false) break;
  }
}

export function runCastShape(
  ctx: QueryWorldContext,
  pos: Fxp1Vec3,
  rot: Fxp1Quat,
  vel: Fxp1Vec3,
  shape: Fxp1AnyShape,
  _targetDist: number,
  maxToi: number,
  stopAtPenetration: boolean,
  filterFlags?: number,
  filterGroups?: number,
  excludeCollider?: Fxp1Collider | null,
  excludeRigidBody?: Fxp1RigidBody | null,
  filterPredicate?: (collider: Fxp1Collider) => boolean,
) {
  const speed = Math.hypot(vel.x, vel.y, vel.z);
  if (!(speed > 1e-12)) return null;
  const invSpeed = 1 / speed;
  const { excludedBodies } = ctx.collectExcludedBodies(
    excludeCollider,
    excludeRigidBody,
    filterPredicate,
  );
  const enc = ctx.queryEncoder;
  enc.reset(0);
  encodeQueryCastShape(
    enc,
    pos,
    rot,
    { x: vel.x * invSpeed, y: vel.y * invSpeed, z: vel.z * invSpeed },
    shape,
    maxToi * speed,
    stopAtPenetration,
    ctx.dim,
    filterFlags,
    filterGroups,
    excludedBodies,
  );
  const reader = ctx.execQueryStream(enc.finish());
  const v = reader.view;
  const p = FXQR_FIRST_PAYLOAD_OFFSET;
  if (v.getUint32(p, true) === 0) return null;
  const ckey = v.getUint32(p + 8, true);
  const col = ctx.getCollider(ckey);
  if (!col) return null;
  const dist = v.getFloat32(p + 12, true);
  const toi = dist * invSpeed;
  const w1 = {
    x: v.getFloat32(p + 16, true),
    y: v.getFloat32(p + 20, true),
    z: v.getFloat32(p + 24, true),
  };
  const n1 = {
    x: v.getFloat32(p + 28, true),
    y: v.getFloat32(p + 32, true),
    z: v.getFloat32(p + 36, true),
  };
  return {
    collider: col,
    time_of_impact: toi,
    timeOfImpact: toi,
    toi,
    witness1: w1,
    witness2: { ...w1 },
    normal1: n1,
    normal2: { x: -n1.x, y: -n1.y, z: -n1.z },
  };
}

export function runSweepSphereAll(
  ctx: QueryWorldContext,
  origin: Fxp1Vec3,
  radius: number,
  dir: Fxp1Vec3,
  maxDist: number,
  filterFlags?: number,
  filterGroups?: number,
  excludedBodies?: readonly number[],
): Array<{
  collider: Fxp1Collider;
  distance: number;
  point: Fxp1Vec3;
  normal: Fxp1Vec3;
}> {
  const dirLen = Math.hypot(dir.x, dir.y, dir.z);
  if (!(dirLen > 1e-12)) return [];
  const inv = 1 / dirLen;
  const enc = ctx.queryEncoder;
  enc.reset(0);
  encodeQuerySweepSphereAll(
    enc,
    origin.x,
    origin.y,
    origin.z,
    radius,
    dir.x * inv,
    dir.y * inv,
    dir.z * inv,
    maxDist,
    filterFlags,
    filterGroups,
    excludedBodies,
  );
  const reader = ctx.execQueryStream(enc.finish());
  const v = reader.view;
  let p = FXQR_FIRST_PAYLOAD_OFFSET;
  const count = v.getUint32(p, true);
  p += 4;
  const out: Array<{
    collider: Fxp1Collider;
    distance: number;
    point: Fxp1Vec3;
    normal: Fxp1Vec3;
  }> = [];
  for (let i = 0; i < count; i++) {
    const ckey = v.getUint32(p + 4, true);
    const dist = v.getFloat32(p + 8, true);
    const pt = {
      x: v.getFloat32(p + 12, true),
      y: v.getFloat32(p + 16, true),
      z: v.getFloat32(p + 20, true),
    };
    const nrm = {
      x: v.getFloat32(p + 24, true),
      y: v.getFloat32(p + 28, true),
      z: v.getFloat32(p + 32, true),
    };
    p += 36;
    const col = ctx.getCollider(ckey);
    if (col) out.push({ collider: col, distance: dist, point: pt, normal: nrm });
  }
  return out;
}

export function runIntersectionsWithShape(
  ctx: QueryWorldContext,
  pos: Fxp1Vec3,
  rot: Fxp1Quat,
  shape: Fxp1AnyShape,
  callback: (collider: Fxp1Collider) => boolean,
  filterFlags?: number,
  filterGroups?: number,
  excludeCollider?: Fxp1Collider | null,
  excludeRigidBody?: Fxp1RigidBody | null,
  filterPredicate?: (collider: Fxp1Collider) => boolean,
): void {
  const { excludedBodies } = ctx.collectExcludedBodies(
    excludeCollider,
    excludeRigidBody,
    undefined,
  );
  const enc = ctx.queryEncoder;
  enc.reset(0);
  encodeQueryOverlapShape(enc, pos, rot, shape, ctx.dim, filterFlags, filterGroups, excludedBodies);
  const reader = ctx.execQueryStream(enc.finish());
  const v = reader.view;
  let p = FXQR_FIRST_PAYLOAD_OFFSET;
  const count = v.getUint32(p, true);
  p += 4;
  for (let i = 0; i < count; i++) {
    const bodyOrColKey = v.getUint32(p, true);
    p += 4;
    const body = ctx.getBody(bodyOrColKey);
    if (body) {
      for (const ch of body.colliderHandles) {
        if (excludeCollider && ch === excludeCollider.handle) continue;
        const col = ctx.getCollider(ch);
        if (!col) continue;
        if (filterPredicate && !filterPredicate(col)) continue;
        if (callback(col) === false) return;
      }
    } else {
      const col = ctx.getCollider(bodyOrColKey);
      if (!col) continue;
      if (excludeCollider && col.handle === excludeCollider.handle) continue;
      if (filterPredicate && !filterPredicate(col)) continue;
      if (callback(col) === false) return;
    }
  }
}

export function runProjectPoint(
  ctx: QueryWorldContext,
  pt: Fxp1Vec3,
  solid: boolean,
  maxDist: number | undefined,
  filterFlags?: number,
  filterGroups?: number,
  excludeCollider?: Fxp1Collider | null,
  excludeRigidBody?: Fxp1RigidBody | null,
  filterPredicate?: (collider: Fxp1Collider) => boolean,
): { collider: Fxp1Collider; point: Fxp1Vec3; isInside: boolean; distance: number } | null {
  const { excludedBodies } = ctx.collectExcludedBodies(
    excludeCollider,
    excludeRigidBody,
    filterPredicate,
  );
  const enc = ctx.queryEncoder;
  enc.reset(0);
  if (maxDist !== undefined && Number.isFinite(maxDist) && solid) {
    encodeQueryClosestPoint(
      enc,
      pt.x,
      pt.y,
      pt.z,
      maxDist,
      filterFlags,
      filterGroups,
      excludedBodies,
    );
  } else {
    encodeQueryPointProjection(
      enc,
      pt.x,
      pt.y,
      pt.z,
      solid,
      filterFlags,
      filterGroups,
      excludedBodies,
    );
  }
  const reader = ctx.execQueryStream(enc.finish());
  const v = reader.view;
  const p = FXQR_FIRST_PAYLOAD_OFFSET;
  if (v.getUint32(p, true) === 0) return null;
  const ckey = v.getUint32(p + 8, true);
  const col = ctx.getCollider(ckey);
  if (!col) return null;
  const isInside = v.getUint32(p + 12, true) !== 0;
  const distance = v.getFloat32(p + 16, true);
  const point = {
    x: v.getFloat32(p + 20, true),
    y: v.getFloat32(p + 24, true),
    z: v.getFloat32(p + 28, true),
  };
  return { collider: col, point, isInside, distance };
}

function drainPushedBodyVelocities(ctx: QueryWorldContext, v: DataView, p: number): void {
  if (p + 4 > v.byteLength || !ctx.applyPushedBodyVelocity) return;
  const pushedCount = v.getUint32(p, true);
  let cursor = p + 4;
  for (let i = 0; i < pushedCount; i++) {
    ctx.applyPushedBodyVelocity(
      v.getUint32(cursor, true),
      v.getFloat32(cursor + 4, true),
      v.getFloat32(cursor + 8, true),
      v.getFloat32(cursor + 12, true),
      v.getFloat32(cursor + 16, true),
      v.getFloat32(cursor + 20, true),
      v.getFloat32(cursor + 24, true),
    );
    cursor += 28;
  }
}

export function runKccMoveQueryScalars(
  ctx: QueryWorldContext,
  entityBodyHandle: number,
  dt: number,
  dx: number,
  dy: number,
  dz: number,
  applyImpulses: boolean,
  filterFlags: number | undefined,
  filterGroups: number | undefined,
  excludedBodies: readonly number[] | undefined,
  singleExcludedBody: number,
  explicitColliderHandle: number,
  target: Pick<Fxp1CharacterController, '_applyMoveScalars'>,
): void {
  const enc = ctx.queryEncoder;
  enc.reset(0);
  encodeQueryKccMove(
    enc,
    entityBodyHandle,
    dt,
    dx,
    dy,
    dz,
    false,
    applyImpulses,
    filterFlags,
    filterGroups,
    excludedBodies,
    explicitColliderHandle,
    singleExcludedBody,
  );
  const reader = ctx.execQueryStream(enc.finish());
  const v = reader.view;
  const p = FXQR_FIRST_PAYLOAD_OFFSET;
  target._applyMoveScalars(
    v.getFloat32(p, true),
    v.getFloat32(p + 4, true),
    v.getFloat32(p + 8, true),
    v.getUint32(p + 12, true) !== 0,
  );
  const evCount = v.getUint32(p + 36, true);
  drainPushedBodyVelocities(ctx, v, p + 40 + evCount * 44);
}

export function runKccMoveQueryXYZ(
  ctx: QueryWorldContext,
  entityBodyHandle: number,
  dt: number,
  dx: number,
  dy: number,
  dz: number,
  applyImpulses: boolean,
  filterFlags?: number,
  filterGroups?: number,
  excludedBodies?: readonly number[],
  explicitColliderHandle?: number,
): KccMoveResult {
  const enc = ctx.queryEncoder;
  enc.reset(0);
  encodeQueryKccMove(
    enc,
    entityBodyHandle,
    dt,
    dx,
    dy,
    dz,
    false, // autoCommit = false (caller updates body + ECS Transform)
    applyImpulses,
    filterFlags,
    filterGroups,
    excludedBodies,
    explicitColliderHandle,
  );
  const reader = ctx.execQueryStream(enc.finish());
  const v = reader.view;
  let p = FXQR_FIRST_PAYLOAD_OFFSET;
  const movement = {
    x: v.getFloat32(p, true),
    y: v.getFloat32(p + 4, true),
    z: v.getFloat32(p + 8, true),
  };
  const grounded = v.getUint32(p + 12, true) !== 0;
  const isSlidingDownSlope = v.getUint32(p + 16, true) !== 0;
  const evCount = v.getUint32(p + 36, true);
  p += 40;
  const collisions: KccMoveResult['collisions'] = [];
  for (let i = 0; i < evCount; i++) {
    const ckey = v.getUint32(p + 4, true);
    const toi = v.getFloat32(p + 8, true);
    const w1 = {
      x: v.getFloat32(p + 12, true),
      y: v.getFloat32(p + 16, true),
      z: v.getFloat32(p + 20, true),
    };
    const n1 = {
      x: v.getFloat32(p + 24, true),
      y: v.getFloat32(p + 28, true),
      z: v.getFloat32(p + 32, true),
    };
    p += 44;
    collisions.push({
      collider: ctx.getCollider(ckey),
      characterPos: { x: 0, y: 0, z: 0 },
      translationApplied: { ...movement },
      translationRemaining: {
        x: dx - movement.x,
        y: dy - movement.y,
        z: dz - movement.z,
      },
      toi,
      witness1: w1,
      witness2: { ...w1 },
      normal1: n1,
      normal2: { x: -n1.x, y: -n1.y, z: -n1.z },
    });
  }
  drainPushedBodyVelocities(ctx, v, p);
  return { movement, grounded, isSlidingDownSlope, collisions };
}

export function runKccMoveQuery(
  ctx: QueryWorldContext,
  entityBodyHandle: number,
  dt: number,
  desired: Fxp1Vec3,
  applyImpulses: boolean,
  filterFlags?: number,
  filterGroups?: number,
  excludedBodies?: readonly number[],
  explicitColliderHandle?: number,
): KccMoveResult {
  return runKccMoveQueryXYZ(
    ctx,
    entityBodyHandle,
    dt,
    desired.x,
    desired.y,
    desired.z,
    applyImpulses,
    filterFlags,
    filterGroups,
    excludedBodies,
    explicitColliderHandle,
  );
}

export function runDebugRenderQuery(
  ctx: QueryWorldContext,
  filterFlags = 0,
): { vertices: Float32Array; colors: Float32Array } {
  const enc = ctx.queryEncoder;
  enc.reset(0);
  encodeQueryDebugLines(enc, filterFlags);
  const reader = ctx.execQueryStream(enc.finish());
  const v = reader.view;
  let p = FXQR_FIRST_PAYLOAD_OFFSET;
  const lineCount = v.getUint32(p, true);
  p += 4;
  if (lineCount === 0) {
    return { vertices: new Float32Array(0), colors: new Float32Array(0) };
  }
  const vertices = new Float32Array(lineCount * 6);
  for (let i = 0; i < lineCount; i++) {
    const ax = v.getFloat32(p, true);
    const ay = v.getFloat32(p + 4, true);
    const az = v.getFloat32(p + 8, true);
    const bx = v.getFloat32(p + 12, true);
    const by = v.getFloat32(p + 16, true);
    const bz = v.getFloat32(p + 20, true);
    p += 24;
    const o = i * 6;
    vertices[o] = ax;
    vertices[o + 1] = ay;
    vertices[o + 2] = az;
    vertices[o + 3] = bx;
    vertices[o + 4] = by;
    vertices[o + 5] = bz;
  }
  const colors = new Float32Array(lineCount * 8);
  for (let i = 0; i < lineCount; i++) {
    const r = v.getFloat32(p, true);
    const g = v.getFloat32(p + 4, true);
    const b = v.getFloat32(p + 8, true);
    const a = v.getFloat32(p + 12, true);
    p += 16;
    const o = i * 8;
    colors[o] = r;
    colors[o + 1] = g;
    colors[o + 2] = b;
    colors[o + 3] = a;
    colors[o + 4] = r;
    colors[o + 5] = g;
    colors[o + 6] = b;
    colors[o + 7] = a;
  }
  return { vertices, colors };
}

export function runReadBodyStateQuery(
  ctx: QueryWorldContext,
  bodyHandle: number,
  fallbackPos: Fxp1Vec3,
): BodyDynamicsSyncSnapshot {
  const enc = ctx.queryEncoder;
  enc.reset(0);
  encodeQueryReadBodyState(enc, [bodyHandle], true);
  const v = ctx.execQueryStream(enc.finish()).view;
  const p = FXQR_FIRST_PAYLOAD_OFFSET + 4; // skip u32 count
  const flags = v.getUint32(p + 4, true);
  if ((flags & 1) === 0) {
    return {
      mass: 0,
      invMass: 0,
      worldCom: { ...fallbackPos },
      localCom: { x: 0, y: 0, z: 0 },
      linvel: { x: 0, y: 0, z: 0 },
      angvel: { x: 0, y: 0, z: 0 },
      principalInertia: { x: 0, y: 0, z: 0 },
      principalInertiaLocalFrame: { x: 0, y: 0, z: 0, w: 1 },
      effectiveInertia: new Float32Array(6),
      effectiveInvInertia: new Float32Array(6),
    };
  }
  const linvel = {
    x: v.getFloat32(p + 36, true),
    y: v.getFloat32(p + 40, true),
    z: v.getFloat32(p + 44, true),
  };
  const angvel = {
    x: v.getFloat32(p + 48, true),
    y: v.getFloat32(p + 52, true),
    z: v.getFloat32(p + 56, true),
  };
  const mass = v.getFloat32(p + 60, true);
  const invMass = v.getFloat32(p + 64, true);
  const localCom = {
    x: v.getFloat32(p + 68, true),
    y: v.getFloat32(p + 72, true),
    z: v.getFloat32(p + 76, true),
  };
  const worldCom = {
    x: v.getFloat32(p + 80, true),
    y: v.getFloat32(p + 84, true),
    z: v.getFloat32(p + 88, true),
  };
  const effectiveInertia = new Float32Array(6);
  const effectiveInvInertia = new Float32Array(6);
  for (let i = 0; i < 6; i++) {
    effectiveInertia[i] = v.getFloat32(p + 92 + i * 4, true);
    effectiveInvInertia[i] = v.getFloat32(p + 116 + i * 4, true);
  }
  return {
    mass,
    invMass,
    worldCom,
    localCom,
    linvel,
    angvel,
    principalInertia: {
      x: effectiveInertia[0] as number,
      y: effectiveInertia[3] as number,
      z: effectiveInertia[5] as number,
    },
    principalInertiaLocalFrame: { x: 0, y: 0, z: 0, w: 1 },
    effectiveInertia,
    effectiveInvInertia,
  };
}

export function runStaticParticipationQuery(
  ctx: QueryWorldContext,
  handles: ArrayLike<number>,
  enabled: ArrayLike<number>,
  apply: boolean,
): boolean {
  if (handles.length !== enabled.length) return false;
  const seen = new Set<number>();
  for (let i = 0; i < handles.length; i++) {
    const h = handles[i] as number;
    const en = enabled[i] as number;
    if (!Number.isInteger(h) || seen.has(h) || (en !== 0 && en !== 1)) return false;
    seen.add(h);
  }
  const enc = ctx.queryEncoder;
  enc.reset(0);
  encodeQueryStaticParticipation(enc, handles, enabled, apply);
  return ctx.execQueryStream(enc.finish()).view.getUint32(FXQR_FIRST_PAYLOAD_OFFSET, true) !== 0;
}

export function runSoftBodyTearQuery(
  ctx: QueryWorldContext,
  softHandle: number,
  edgeIndex: number,
): boolean {
  const enc = ctx.queryEncoder;
  enc.reset(0);
  encodeQuerySoftBodyOp(enc, 1, softHandle, edgeIndex);
  return ctx.execQueryStream(enc.finish()).view.getUint32(FXQR_FIRST_PAYLOAD_OFFSET, true) !== 0;
}

export function runSoftBodyReadTopologyQuery(
  ctx: QueryWorldContext,
  softHandle: number,
): {
  edges: Uint32Array;
  cells: Uint32Array;
  boundary: Uint32Array;
  positions: Float32Array;
  velocities: Float32Array;
} | null {
  const enc = ctx.queryEncoder;
  enc.reset(0);
  encodeQuerySoftBodyOp(enc, 2, softHandle);
  const v = ctx.execQueryStream(enc.finish()).view;
  let p = FXQR_FIRST_PAYLOAD_OFFSET;
  if (v.getUint32(p, true) === 0) return null;
  p += 4;
  const edgeCount = v.getUint32(p, true);
  p += 4;
  const edges = new Uint32Array(edgeCount * 2);
  for (let i = 0; i < edgeCount * 2; i++) {
    edges[i] = v.getUint32(p, true);
    p += 4;
  }
  const cellCount = v.getUint32(p, true);
  p += 4;
  const cells = new Uint32Array(cellCount * 4);
  for (let i = 0; i < cellCount * 4; i++) {
    cells[i] = v.getUint32(p, true);
    p += 4;
  }
  const triCount = v.getUint32(p, true);
  p += 4;
  const boundary = new Uint32Array(triCount * 3);
  for (let i = 0; i < triCount * 3; i++) {
    boundary[i] = v.getUint32(p, true);
    p += 4;
  }
  const vCount = v.getUint32(p, true);
  p += 4;
  const positions = new Float32Array(vCount * 3);
  for (let i = 0; i < vCount * 3; i++) {
    positions[i] = v.getFloat32(p, true);
    p += 4;
  }
  const velocities = new Float32Array(vCount * 3);
  for (let i = 0; i < vCount * 3; i++) {
    velocities[i] = v.getFloat32(p, true);
    p += 4;
  }
  return { edges, cells, boundary, positions, velocities };
}

export function runSoftBodyMetricQuery(
  ctx: QueryWorldContext,
  softHandle: number,
  kind: 1 | 2 | 3,
  index: number,
): number {
  const enc = ctx.queryEncoder;
  enc.reset(0);
  encodeQuerySoftBodyOp(enc, 3, softHandle, kind, index);
  const v = ctx.execQueryStream(enc.finish()).view;
  const p = FXQR_FIRST_PAYLOAD_OFFSET;
  if (v.getUint32(p, true) === 0) return 0;
  return v.getFloat32(p + 4, true);
}

export interface BatchRaySpec {
  readonly origin: Fxp1Vec3;
  readonly dir: Fxp1Vec3;
  readonly maxToi: number;
  readonly solid: boolean;
  readonly filterFlags?: number;
  readonly filterGroups?: number;
}

function decodeSingleRayRecord(
  ctx: QueryWorldContext,
  v: DataView,
  p: number,
  invDir: number,
  withNormal: boolean,
) {
  if (v.getUint32(p, true) === 0) return null;
  const col = ctx.getCollider(v.getUint32(p + 8, true));
  if (!col) return null;
  const toi = v.getFloat32(p + 12, true) * invDir;
  const normal = withNormal
    ? {
        x: v.getFloat32(p + 28, true),
        y: v.getFloat32(p + 32, true),
        z: v.getFloat32(p + 36, true),
      }
    : { x: 0, y: 0, z: 0 };
  return { collider: col, timeOfImpact: toi, toi, normal };
}

export function runCastRaysBatch(
  ctx: QueryWorldContext,
  rays: readonly BatchRaySpec[],
  withNormal: boolean,
) {
  const out: Array<ReturnType<typeof decodeSingleRayRecord>> = new Array(rays.length).fill(null);
  const invDirs: number[] = [];
  const validIndices: number[] = [];
  const enc = ctx.queryEncoder;
  enc.reset(0);
  for (let i = 0; i < rays.length; i++) {
    const q = rays[i];
    if (!q) continue;
    const dirLen = Math.hypot(q.dir.x, q.dir.y, q.dir.z);
    if (!(dirLen > 1e-12)) continue;
    const invDir = 1 / dirLen;
    validIndices.push(i);
    invDirs.push(invDir);
    encodeQueryRaycast(
      enc,
      false,
      q.origin.x,
      q.origin.y,
      q.origin.z,
      q.dir.x * invDir,
      q.dir.y * invDir,
      q.dir.z * invDir,
      q.maxToi * dirLen,
      q.solid,
      q.filterFlags,
      q.filterGroups,
      [],
    );
  }
  if (validIndices.length === 0) return out;
  const v = ctx.execQueryStream(enc.finish()).view;
  let cursor = 16;
  for (let k = 0; k < validIndices.length; k++) {
    const rawLen = v.getUint32(cursor + 4, true);
    out[validIndices[k] as number] = decodeSingleRayRecord(
      ctx,
      v,
      cursor + 8,
      invDirs[k] as number,
      withNormal,
    );
    cursor += 8 + ((rawLen + 3) & ~3);
  }
  return out;
}

export interface BatchCastShapeSpec {
  readonly pos: Fxp1Vec3;
  readonly rot: Fxp1Quat;
  readonly vel: Fxp1Vec3;
  readonly maxToi: number;
  readonly stopAtPenetration: boolean;
}

function decodeSingleShapeCastRecord(
  ctx: QueryWorldContext,
  v: DataView,
  p: number,
  invSpeed: number,
) {
  if (v.getUint32(p, true) === 0) return null;
  const col = ctx.getCollider(v.getUint32(p + 8, true));
  if (!col) return null;
  const toi = v.getFloat32(p + 12, true) * invSpeed;
  const w1 = {
    x: v.getFloat32(p + 16, true),
    y: v.getFloat32(p + 20, true),
    z: v.getFloat32(p + 24, true),
  };
  const n1 = {
    x: v.getFloat32(p + 28, true),
    y: v.getFloat32(p + 32, true),
    z: v.getFloat32(p + 36, true),
  };
  return {
    collider: col,
    time_of_impact: toi,
    timeOfImpact: toi,
    toi,
    witness1: w1,
    witness2: { ...w1 },
    normal1: n1,
    normal2: { x: -n1.x, y: -n1.y, z: -n1.z },
  };
}

export function runCastShapesBatch(
  ctx: QueryWorldContext,
  shape: Fxp1AnyShape,
  casts: readonly BatchCastShapeSpec[],
  filterFlags?: number,
  filterGroups?: number,
  excludedBodies: readonly number[] = [],
) {
  const out: Array<ReturnType<typeof decodeSingleShapeCastRecord>> = new Array(casts.length).fill(
    null,
  );
  const invSpeeds: number[] = [];
  const validIndices: number[] = [];
  const enc = ctx.queryEncoder;
  enc.reset(0);
  for (let i = 0; i < casts.length; i++) {
    const q = casts[i];
    if (!q) continue;
    const speed = Math.hypot(q.vel.x, q.vel.y, q.vel.z);
    if (!(speed > 1e-12)) continue;
    const invSpeed = 1 / speed;
    validIndices.push(i);
    invSpeeds.push(invSpeed);
    encodeQueryCastShape(
      enc,
      q.pos,
      q.rot,
      { x: q.vel.x * invSpeed, y: q.vel.y * invSpeed, z: q.vel.z * invSpeed },
      shape,
      q.maxToi * speed,
      q.stopAtPenetration,
      ctx.dim,
      filterFlags,
      filterGroups,
      excludedBodies,
    );
  }
  if (validIndices.length === 0) return out;
  const v = ctx.execQueryStream(enc.finish()).view;
  let cursor = 16;
  for (let k = 0; k < validIndices.length; k++) {
    const rawLen = v.getUint32(cursor + 4, true);
    out[validIndices[k] as number] = decodeSingleShapeCastRecord(
      ctx,
      v,
      cursor + 8,
      invSpeeds[k] as number,
    );
    cursor += 8 + ((rawLen + 3) & ~3);
  }
  return out;
}
