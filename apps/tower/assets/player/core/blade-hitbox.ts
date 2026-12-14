import type { EntityHandle } from '@forgeax/engine/ecs';
import type { HurtboxCapsuleData } from '../contracts/combat-contract.ts';
import type { Vec3 } from '../contracts/package-guids.ts';

/** Default swept blade interpolation substeps per fixed simulation tick. */
export const DEFAULT_BLADE_SWEEP_SUBSTEPS = 4;

/** Radius in meters added around the swept greatsword segment. */
export const DEFAULT_BLADE_RADIUS_M = 0.08;

/** Preallocated hit record populated when a swept blade intersects an active hurtbox capsule. */
export interface BladeHitResult {
  readonly targetId: string;
  readonly owner: EntityHandle;
  readonly hitWorldPos: Vec3;
  /** Interpolation fraction in [0, 1] between previous and current blade frame. */
  readonly substepAlpha: number;
  /** Shortest distance in meters between the interpolated blade segment and capsule axis. */
  readonly distanceM: number;
}

/** Mutable scratch buffer for zero-allocation segment-to-segment closest-point queries. */
export interface SegmentClosestScratch {
  /** Closest point on segment P (blade). */
  pX: number;
  pY: number;
  pZ: number;
  /** Closest point on segment Q (capsule axis). */
  qX: number;
  qY: number;
  qZ: number;
  /** Parameter s in [0, 1] along segment P. */
  s: number;
  /** Parameter t in [0, 1] along segment Q. */
  t: number;
  /** Squared distance between closest points. */
  distSq: number;
}

/** Creates a reusable scratch buffer for `segmentToSegmentClosest`. */
export function createSegmentClosestScratch(): SegmentClosestScratch {
  return {
    pX: 0,
    pY: 0,
    pZ: 0,
    qX: 0,
    qY: 0,
    qZ: 0,
    s: 0,
    t: 0,
    distSq: 0,
  };
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * Exact zero-allocation closest-points algorithm between 3D line segments
 * P = [p0, p1] and Q = [q0, q1] (Christer Ericson, RTCD §5.1.9).
 * Writes closest points and squared distance into `out` and returns `out.distSq`.
 */
export function segmentToSegmentClosest(
  p0x: number,
  p0y: number,
  p0z: number,
  p1x: number,
  p1y: number,
  p1z: number,
  q0x: number,
  q0y: number,
  q0z: number,
  q1x: number,
  q1y: number,
  q1z: number,
  out: SegmentClosestScratch,
): number {
  const eps = 1e-10;
  const d1x = p1x - p0x;
  const d1y = p1y - p0y;
  const d1z = p1z - p0z;
  const d2x = q1x - q0x;
  const d2y = q1y - q0y;
  const d2z = q1z - q0z;
  const rx = p0x - q0x;
  const ry = p0y - q0y;
  const rz = p0z - q0z;

  const a = d1x * d1x + d1y * d1y + d1z * d1z;
  const e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;

  let s = 0;
  let t = 0;

  if (a <= eps && e <= eps) {
    s = 0;
    t = 0;
  } else if (a <= eps) {
    s = 0;
    t = clamp01(f / e);
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= eps) {
      t = 0;
      s = clamp01(-c / a);
    } else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z;
      const denom = a * e - b * b;

      if (denom > eps) {
        s = clamp01((b * f - c * e) / denom);
      } else {
        s = 0;
      }

      const tNom = b * s + f;
      if (tNom < 0) {
        t = 0;
        s = clamp01(-c / a);
      } else if (tNom > e) {
        t = 1;
        s = clamp01((b - c) / a);
      } else {
        t = tNom / e;
      }
    }
  }

  const px = p0x + d1x * s;
  const py = p0y + d1y * s;
  const pz = p0z + d1z * s;
  const qx = q0x + d2x * t;
  const qy = q0y + d2y * t;
  const qz = q0z + d2z * t;

  const dx = px - qx;
  const dy = py - qy;
  const dz = pz - qz;
  const distSq = dx * dx + dy * dy + dz * dz;

  out.pX = px;
  out.pY = py;
  out.pZ = pz;
  out.qX = qx;
  out.qY = qy;
  out.qZ = qz;
  out.s = s;
  out.t = t;
  out.distSq = distSq;
  return distSq;
}

/** Output scratch for a single swept segment-vs-capsule intersection test. */
export interface SweepCapsuleHitScratch {
  hit: boolean;
  hitX: number;
  hitY: number;
  hitZ: number;
  substepAlpha: number;
  distanceM: number;
}

export function createSweepCapsuleHitScratch(): SweepCapsuleHitScratch {
  return {
    hit: false,
    hitX: 0,
    hitY: 0,
    hitZ: 0,
    substepAlpha: 0,
    distanceM: Infinity,
  };
}

/**
 * Tests a linearly swept blade segment (`prevBase->prevTip` to `currBase->currTip`)
 * against a capsule hurtbox across `substeps` equal intervals (default 4: alpha = 0, 0.25, 0.5, 0.75, 1.0).
 * Completely allocation-free when `segScratch` and `out` are reused.
 */
export function sweepSegmentVsCapsule(
  prevBase: Vec3,
  prevTip: Vec3,
  currBase: Vec3,
  currTip: Vec3,
  capsuleBottom: Vec3,
  capsuleTop: Vec3,
  capsuleRadius: number,
  segScratch: SegmentClosestScratch,
  out: SweepCapsuleHitScratch,
  substeps: number = DEFAULT_BLADE_SWEEP_SUBSTEPS,
  bladeRadiusM = 0,
): boolean {
  const effectiveRadius = Math.max(0, capsuleRadius + bladeRadiusM);
  const effectiveRadiusSq = effectiveRadius * effectiveRadius;
  const steps = Math.max(1, Math.floor(substeps));

  const pbX = prevBase[0];
  const pbY = prevBase[1];
  const pbZ = prevBase[2];
  const ptX = prevTip[0];
  const ptY = prevTip[1];
  const ptZ = prevTip[2];

  const dbX = currBase[0] - pbX;
  const dbY = currBase[1] - pbY;
  const dbZ = currBase[2] - pbZ;
  const dtX = currTip[0] - ptX;
  const dtY = currTip[1] - ptY;
  const dtZ = currTip[2] - ptZ;

  const cbX = capsuleBottom[0];
  const cbY = capsuleBottom[1];
  const cbZ = capsuleBottom[2];
  const ctX = capsuleTop[0];
  const ctY = capsuleTop[1];
  const ctZ = capsuleTop[2];

  for (let i = 0; i <= steps; i++) {
    const alpha = i / steps;
    const bx = pbX + dbX * alpha;
    const by = pbY + dbY * alpha;
    const bz = pbZ + dbZ * alpha;
    const tx = ptX + dtX * alpha;
    const ty = ptY + dtY * alpha;
    const tz = ptZ + dtZ * alpha;

    const distSq = segmentToSegmentClosest(
      bx,
      by,
      bz,
      tx,
      ty,
      tz,
      cbX,
      cbY,
      cbZ,
      ctX,
      ctY,
      ctZ,
      segScratch,
    );

    if (distSq <= effectiveRadiusSq) {
      out.hit = true;
      out.hitX = 0.5 * (segScratch.pX + segScratch.qX);
      out.hitY = 0.5 * (segScratch.pY + segScratch.qY);
      out.hitZ = 0.5 * (segScratch.pZ + segScratch.qZ);
      out.substepAlpha = alpha;
      out.distanceM = Math.sqrt(distSq);
      return true;
    }
  }

  out.hit = false;
  out.substepAlpha = 0;
  out.distanceM = Infinity;
  return false;
}

interface MutableBladeHitResult {
  targetId: string;
  owner: EntityHandle;
  hitWorldPos: [number, number, number];
  substepAlpha: number;
  distanceM: number;
}

const DEFAULT_HIT_POOL_CAPACITY = 16;

/**
 * Zero-allocation 4-substep swept blade hitbox evaluator with per-swing `hitTargetIds`
 * deduplication so each greatsword swing registers at most one hit per target.
 */
export class BladeHitboxSweeper {
  private readonly substeps: number;
  private readonly bladeRadiusM: number;
  private readonly hitPool: MutableBladeHitResult[];
  private readonly activeHits: BladeHitResult[] = [];
  private readonly hitTargetIds = new Set<string>();
  private readonly segScratch: SegmentClosestScratch = createSegmentClosestScratch();
  private readonly sweepScratch: SweepCapsuleHitScratch = createSweepCapsuleHitScratch();

  private readonly prevBase: [number, number, number] = [0, 0, 0];
  private readonly prevTip: [number, number, number] = [0, 0, 0];
  private hasPrevSample = false;
  private currentSwingId = -1;

  constructor(
    options: {
      readonly substeps?: number;
      readonly bladeRadiusM?: number;
      readonly maxHitsPerSweep?: number;
    } = {},
  ) {
    this.substeps = Math.max(1, Math.floor(options.substeps ?? DEFAULT_BLADE_SWEEP_SUBSTEPS));
    this.bladeRadiusM = Math.max(0, options.bladeRadiusM ?? DEFAULT_BLADE_RADIUS_M);
    const capacity = Math.max(4, options.maxHitsPerSweep ?? DEFAULT_HIT_POOL_CAPACITY);
    this.hitPool = Array.from({ length: capacity }, () => ({
      targetId: '',
      owner: 0 as unknown as EntityHandle,
      hitWorldPos: [0, 0, 0] as [number, number, number],
      substepAlpha: 0,
      distanceM: 0,
    }));
  }

  /** Starts a new swing, clearing `hitTargetIds` and resetting the previous blade sample. */
  beginSwing(swingId: number): void {
    this.currentSwingId = swingId;
    this.hitTargetIds.clear();
    this.hasPrevSample = false;
    this.activeHits.length = 0;
  }

  /** Ends the current active window so the next swing does not interpolate from stale samples. */
  endSwing(): void {
    this.hasPrevSample = false;
    this.activeHits.length = 0;
  }

  /** Resets all state (e.g. on player death or respawn). */
  reset(): void {
    this.currentSwingId = -1;
    this.hitTargetIds.clear();
    this.hasPrevSample = false;
    this.activeHits.length = 0;
  }

  /** Seeds the previous blade segment explicitly (useful when entering active frames from startup). */
  primeSample(bladeBase: Vec3, bladeTip: Vec3): void {
    this.prevBase[0] = bladeBase[0];
    this.prevBase[1] = bladeBase[1];
    this.prevBase[2] = bladeBase[2];
    this.prevTip[0] = bladeTip[0];
    this.prevTip[1] = bladeTip[1];
    this.prevTip[2] = bladeTip[2];
    this.hasPrevSample = true;
  }

  /** Returns true if `targetId` was already hit during the current swing. */
  hasHit(targetId: string): boolean {
    return this.hitTargetIds.has(targetId);
  }

  /** Read-only view of all target IDs already struck during the active swing. */
  getHitTargetIds(): ReadonlySet<string> {
    return this.hitTargetIds;
  }

  /** Current swing identifier tracked by this sweeper. */
  getCurrentSwingId(): number {
    return this.currentSwingId;
  }

  /**
   * Sweeps the blade segment from the previous frame's `(bladeBase, bladeTip)` to the current
   * frame's `(bladeBase, bladeTip)` across 4 substeps against all active hurtbox capsules.
   * Returns a reused array of newly struck targets (zero allocations per call).
   */
  sweep(
    swingId: number,
    currBase: Vec3,
    currTip: Vec3,
    hurtboxes: readonly HurtboxCapsuleData[],
    overrideSubsteps?: number,
    overrideBladeRadiusM?: number,
  ): readonly BladeHitResult[] {
    if (swingId !== this.currentSwingId) {
      this.beginSwing(swingId);
    }

    this.activeHits.length = 0;

    if (!this.hasPrevSample) {
      this.prevBase[0] = currBase[0];
      this.prevBase[1] = currBase[1];
      this.prevBase[2] = currBase[2];
      this.prevTip[0] = currTip[0];
      this.prevTip[1] = currTip[1];
      this.prevTip[2] = currTip[2];
      this.hasPrevSample = true;
    }

    const steps = overrideSubsteps ?? this.substeps;
    const radius = overrideBladeRadiusM ?? this.bladeRadiusM;
    const poolLimit = this.hitPool.length;

    for (let i = 0; i < hurtboxes.length; i++) {
      const box = hurtboxes[i];
      if (!box.active || this.hitTargetIds.has(box.targetId)) {
        continue;
      }

      const intersected = sweepSegmentVsCapsule(
        this.prevBase,
        this.prevTip,
        currBase,
        currTip,
        box.worldBottom,
        box.worldTop,
        box.radius,
        this.segScratch,
        this.sweepScratch,
        steps,
        radius,
      );

      if (intersected) {
        this.hitTargetIds.add(box.targetId);
        const slotIdx = this.activeHits.length;
        if (slotIdx < poolLimit) {
          const slot = this.hitPool[slotIdx];
          slot.targetId = box.targetId;
          slot.owner = box.owner;
          slot.hitWorldPos[0] = this.sweepScratch.hitX;
          slot.hitWorldPos[1] = this.sweepScratch.hitY;
          slot.hitWorldPos[2] = this.sweepScratch.hitZ;
          slot.substepAlpha = this.sweepScratch.substepAlpha;
          slot.distanceM = this.sweepScratch.distanceM;
          this.activeHits.push(slot);
        }
      }
    }

    // Store current frame blade endpoints for the next tick's swept interpolation.
    this.prevBase[0] = currBase[0];
    this.prevBase[1] = currBase[1];
    this.prevBase[2] = currBase[2];
    this.prevTip[0] = currTip[0];
    this.prevTip[1] = currTip[1];
    this.prevTip[2] = currTip[2];

    return this.activeHits;
  }
}
