// Per-frame camera reprojection and moving-rigid-object screen velocity tracker for Kernel Motion Blur.

import type { World } from '@forgeax/engine-ecs';
import {
  type KernelStandardCameraInput,
  type KernelStandardMotionBlurObjectVelocity,
  kernelMat4Multiply,
} from '@forgeax/engine-render-kernel';
import { GlobalTransform, Transform } from '@forgeax/engine-scene';
import { MeshFilter } from '../components/mesh-filter';
import { MeshRenderer } from '../components/mesh-renderer';
import { resolveVisibility } from '../extract/visibility';
import { writePoseMatrixAt } from './ecs-extract';
import type { EcsSceneSource } from './ecs-scene-source';

const DEFAULT_LOCAL_AABB = new Float32Array([-0.5, -0.5, -0.5, 0.5, 0.5, 0.5]);
const MAX_TRACKED_MOVING_OBJECTS = 32;

interface ProjectedBounds {
  minU: number;
  minV: number;
  maxU: number;
  maxV: number;
  minZ: number;
  maxZ: number;
  valid: boolean;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function projectPoint(
  mvp: Float32Array,
  x: number,
  y: number,
  z: number,
  out: [number, number, number],
): boolean {
  const cx = (mvp[0] ?? 0) * x + (mvp[4] ?? 0) * y + (mvp[8] ?? 0) * z + (mvp[12] ?? 0);
  const cy = (mvp[1] ?? 0) * x + (mvp[5] ?? 0) * y + (mvp[9] ?? 0) * z + (mvp[13] ?? 0);
  const cz = (mvp[2] ?? 0) * x + (mvp[6] ?? 0) * y + (mvp[10] ?? 0) * z + (mvp[14] ?? 0);
  const cw = (mvp[3] ?? 0) * x + (mvp[7] ?? 0) * y + (mvp[11] ?? 0) * z + (mvp[15] ?? 0);
  if (!Number.isFinite(cw) || cw <= 1e-4) return false;
  const invW = 1 / cw;
  out[0] = cx * invW * 0.5 + 0.5;
  out[1] = 0.5 - cy * invW * 0.5;
  out[2] = clamp01(cz * invW);
  return true;
}

function accumulateProjectedAabb(
  mvp: Float32Array,
  aabb: Float32Array,
  recordDepth: boolean,
  acc: ProjectedBounds,
  pt: [number, number, number],
): void {
  const x0 = aabb[0] ?? -0.5;
  const y0 = aabb[1] ?? -0.5;
  const z0 = aabb[2] ?? -0.5;
  const x1 = aabb[3] ?? 0.5;
  const y1 = aabb[4] ?? 0.5;
  const z1 = aabb[5] ?? 0.5;
  for (let c = 0; c < 8; c++) {
    const px = (c & 1) !== 0 ? x1 : x0;
    const py = (c & 2) !== 0 ? y1 : y0;
    const pz = (c & 4) !== 0 ? z1 : z0;
    if (!projectPoint(mvp, px, py, pz, pt)) continue;
    acc.valid = true;
    if (pt[0] < acc.minU) acc.minU = pt[0];
    if (pt[0] > acc.maxU) acc.maxU = pt[0];
    if (pt[1] < acc.minV) acc.minV = pt[1];
    if (pt[1] > acc.maxV) acc.maxV = pt[1];
    if (recordDepth) {
      if (pt[2] < acc.minZ) acc.minZ = pt[2];
      if (pt[2] > acc.maxZ) acc.maxZ = pt[2];
    }
  }
}

function hasObjectMovedSignificantly(curr: Float32Array, prev: Float32Array): boolean {
  const dx = (curr[12] ?? 0) - (prev[12] ?? 0);
  const dy = (curr[13] ?? 0) - (prev[13] ?? 0);
  const dz = (curr[14] ?? 0) - (prev[14] ?? 0);
  const distSq = dx * dx + dy * dy + dz * dz;
  if (distSq >= 25.0) return false;
  if (distSq > 1e-10) return true;
  for (let i = 0; i < 12; i++) {
    if (Math.abs((curr[i] ?? 0) - (prev[i] ?? 0)) > 1e-5) return true;
  }
  return false;
}

function buildMovingObjectVelocity(
  currVp: Float32Array,
  prevVp: Float32Array,
  currWorld: Float32Array,
  prevWorld: Float32Array,
  aabb: Float32Array,
  currMvp: Float32Array,
  prevMvp: Float32Array,
): KernelStandardMotionBlurObjectVelocity | undefined {
  kernelMat4Multiply(currVp, currWorld, currMvp);
  kernelMat4Multiply(prevVp, prevWorld, prevMvp);
  const cx = ((aabb[0] ?? -0.5) + (aabb[3] ?? 0.5)) * 0.5;
  const cy = ((aabb[1] ?? -0.5) + (aabb[4] ?? 0.5)) * 0.5;
  const cz = ((aabb[2] ?? -0.5) + (aabb[5] ?? 0.5)) * 0.5;
  const currPt: [number, number, number] = [0, 0, 0];
  const prevPt: [number, number, number] = [0, 0, 0];
  if (!projectPoint(currMvp, cx, cy, cz, currPt) || !projectPoint(prevMvp, cx, cy, cz, prevPt)) {
    return undefined;
  }
  const velU = currPt[0] - prevPt[0];
  const velV = currPt[1] - prevPt[1];
  if (velU * velU + velV * velV < 1e-8) return undefined;

  const acc: ProjectedBounds = {
    minU: Infinity,
    minV: Infinity,
    maxU: -Infinity,
    maxV: -Infinity,
    minZ: Infinity,
    maxZ: -Infinity,
    valid: false,
  };
  const pt: [number, number, number] = [0, 0, 0];
  accumulateProjectedAabb(currMvp, aabb, true, acc, pt);
  accumulateProjectedAabb(prevMvp, aabb, false, acc, pt);
  if (!acc.valid || acc.maxU < 0 || acc.minU > 1 || acc.maxV < 0 || acc.minV > 1) {
    return undefined;
  }
  const padU = Math.abs(velU) * 0.75 + 0.004;
  const padV = Math.abs(velV) * 0.75 + 0.004;
  return {
    boundsUv: [
      clamp01(acc.minU - padU),
      clamp01(acc.minV - padV),
      clamp01(acc.maxU + padU),
      clamp01(acc.maxV + padV),
    ],
    velUv: [velU, velV],
    depthRange: [
      Number.isFinite(acc.minZ) ? acc.minZ : 0,
      Number.isFinite(acc.maxZ) ? acc.maxZ : 1,
    ],
  };
}

export class EcsMotionBlurSync {
  private readonly prevViewProj = new Float32Array(16);
  private readonly outPrevViewProj = new Float32Array(16);
  private hasPrevViewProj = false;
  private active = false;
  private readonly prevWorldMats = new Map<number, Float32Array>();
  private readonly seenEntities = new Set<number>();
  private readonly scratchWorld = new Float32Array(16);
  private readonly scratchCurrMvp = new Float32Array(16);
  private readonly scratchPrevMvp = new Float32Array(16);

  /** Returns `true` when motion blur was active on the most recent `augmentCamera` call. */
  isActive(): boolean {
    return this.active;
  }

  reset(): void {
    this.hasPrevViewProj = false;
    this.active = false;
    this.prevWorldMats.clear();
    this.seenEntities.clear();
  }

  augmentCamera(
    world: World,
    ecsSource: EcsSceneSource,
    camera: KernelStandardCameraInput,
    deltaSeconds: number | undefined,
  ): KernelStandardCameraInput {
    const mb = camera.motionBlur;
    if (mb === undefined || mb.shutterAngle <= 0 || mb.maxRadiusPixels <= 0) {
      this.active = false;
      if (this.hasPrevViewProj || this.prevWorldMats.size > 0) this.reset();
      return camera;
    }

    const activeVp = camera.unjitteredViewProj ?? camera.viewProj;
    const prevVp = this.hasPrevViewProj ? this.prevViewProj : activeVp;
    const movingObjects = this.collectMovingObjects(world, ecsSource, activeVp, prevVp);
    this.outPrevViewProj.set(prevVp);
    this.prevViewProj.set(activeVp);
    this.hasPrevViewProj = true;
    this.active = true;

    const dt =
      deltaSeconds !== undefined && Number.isFinite(deltaSeconds) && deltaSeconds > 0
        ? deltaSeconds
        : mb.deltaSeconds;
    return {
      ...camera,
      motionBlur: {
        ...mb,
        deltaSeconds: dt,
        prevViewProj: this.outPrevViewProj,
        movingObjects,
      },
    };
  }

  private collectMovingObjects(
    world: World,
    ecsSource: EcsSceneSource,
    currVp: Float32Array,
    prevVp: Float32Array,
  ): readonly KernelStandardMotionBlurObjectVelocity[] {
    const q = world.query({
      read: [MeshFilter, MeshRenderer],
      optional: [Transform, GlobalTransform],
    });
    if (!q.ok) return [];
    const visibility = resolveVisibility(world);
    const results: KernelStandardMotionBlurObjectVelocity[] = [];
    this.seenEntities.clear();
    q.value.forEach((row) => {
      if (visibility.effective(row.entity) === 'hidden') return;
      const entityId = Number(row.entity);
      this.seenEntities.add(entityId);
      writePoseMatrixAt(row.get(GlobalTransform), row.get(Transform), this.scratchWorld, 0);
      let prev = this.prevWorldMats.get(entityId);
      if (prev !== undefined && hasObjectMovedSignificantly(this.scratchWorld, prev)) {
        const mf = row.get(MeshFilter);
        const aabb = ecsSource.getMeshLocalAabb(Number(mf.assetHandle)) ?? DEFAULT_LOCAL_AABB;
        const vel = buildMovingObjectVelocity(
          currVp,
          prevVp,
          this.scratchWorld,
          prev,
          aabb,
          this.scratchCurrMvp,
          this.scratchPrevMvp,
        );
        if (vel !== undefined) results.push(vel);
      }
      if (prev === undefined) {
        prev = new Float32Array(16);
        this.prevWorldMats.set(entityId, prev);
      }
      prev.set(this.scratchWorld);
    });
    for (const id of this.prevWorldMats.keys()) {
      if (!this.seenEntities.has(id)) this.prevWorldMats.delete(id);
    }
    if (results.length > MAX_TRACKED_MOVING_OBJECTS) {
      results.sort(
        (a, b) =>
          b.velUv[0] * b.velUv[0] +
          b.velUv[1] * b.velUv[1] -
          (a.velUv[0] * a.velUv[0] + a.velUv[1] * a.velUv[1]),
      );
      results.length = MAX_TRACKED_MOVING_OBJECTS;
    }
    return results;
  }
}
